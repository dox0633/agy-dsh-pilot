// 并发模型探活引擎：直接通过 DSH 宿主 ctx.llm.stream 发送极简探活请求，
// 不创建会话、不污染桌面端侧边栏，拿到首字即中止流以节省额度，并按最快可用排序返回。

import { classifyFailure } from './classifier.js'
import { flattenCatalog, formatModelSelection, resolveModelSpec } from './effort.js'

const PROBE_USER_TEXT = 'Reply with OK.'
// 显式携带 system 提示以兼容要求首条消息为 system role 的网关
const PROBE_SYSTEM_TEXT = 'You are a concise assistant.'
const NON_CHAT_MODEL_RE = /seedance|whisper|tts|embedding|rerank|imagen|veo|sora|flux|midjourney/i

/**
 * 选择要探活的模型集合（支持指定候选列表、按渠道筛选、或跨渠道均衡抽样）。
 */
function selectProbeTargets(catalog, { models, providers, exclude_providers, limit }) {
  const maxTargets = Math.min(Math.max(Math.floor(Number(limit) || 12), 1), 40)
  const excludeSet = new Set((Array.isArray(exclude_providers) ? exclude_providers : []).map((p) => String(p).toLowerCase()))
  const flat = flattenCatalog(catalog)
  const targets = []
  const preErrors = []
  const seen = new Set()

  const add = (entry) => {
    const key = `${entry.provider}/${entry.model}`
    if (seen.has(key)) return
    seen.add(key)
    targets.push({ provider: entry.provider, model: entry.model, name: entry.name })
  }

  if (Array.isArray(models) && models.length > 0) {
    for (const raw of models.slice(0, maxTargets)) {
      const spec = String(raw ?? '').trim()
      if (!spec) continue
      try {
        add(resolveModelSpec(catalog, spec))
      } catch (err) {
        const slash = spec.indexOf('/')
        preErrors.push({
          provider: slash > 0 ? spec.slice(0, slash) : null,
          model: slash > 0 ? spec.slice(slash + 1) : spec,
          name: spec,
          ok: false,
          latency_ms: 0,
          failure_kind: 'model_unavailable',
          error: String(err?.message ?? err),
        })
      }
    }
    return { targets, preErrors }
  }

  if (Array.isArray(providers) && providers.length > 0) {
    const want = new Set(providers.map((p) => String(p).toLowerCase()))
    for (const item of flat) {
      if (!want.has(item.provider.toLowerCase()) || excludeSet.has(item.provider.toLowerCase())) continue
      if (NON_CHAT_MODEL_RE.test(item.model)) continue
      add(item)
      if (targets.length >= maxTargets) break
    }
    return { targets, preErrors }
  }

  // 默认均衡抽样：优先纳入当前默认模型，再按渠道轮询抽取对话模型，避免盲扫过多渠道
  if (catalog?.default?.provider && catalog?.default?.model && !excludeSet.has(catalog.default.provider.toLowerCase())) {
    const defItem = flat.find((x) => x.provider === catalog.default.provider && x.model === catalog.default.model)
    if (defItem) add(defItem)
  }

  const byProvider = new Map()
  for (const item of flat) {
    if (excludeSet.has(item.provider.toLowerCase()) || NON_CHAT_MODEL_RE.test(item.model)) continue
    if (!byProvider.has(item.provider)) byProvider.set(item.provider, [])
    byProvider.get(item.provider).push(item)
  }
  const buckets = [...byProvider.values()]
  for (let round = 0; targets.length < maxTargets; round++) {
    let progressed = false
    for (const bucket of buckets) {
      if (round < bucket.length) {
        add(bucket[round])
        progressed = true
        if (targets.length >= maxTargets) break
      }
    }
    if (!progressed) break
  }
  return { targets, preErrors }
}

/**
 * 探测单个模型：识别 ctx.llm.stream 归一化的 finish(error) 帧与直接抛错，首字即停流。
 */
async function probeSingleModel(llm, target, timeoutMs) {
  const startedAt = Date.now()
  const controller = new AbortController()
  let timedOut = false
  let gotContent = false
  let stoppedEarly = false

  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error(`Probe timeout after ${timeoutMs}ms`))
  }, timeoutMs)
  timer.unref?.()

  try {
    const stream = llm.stream({
      provider: target.provider,
      model: target.model,
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: PROBE_USER_TEXT }],
        source: { kind: 'user' },
      }],
      system: PROBE_SYSTEM_TEXT,
      maxTokens: 16,
      maxOutputTokens: 16,
      signal: controller.signal,
    })

    for await (const chunk of stream) {
      if (chunk?.type === 'finish' && chunk?.reason?.kind === 'error') {
        const failure = chunk.reason.failure ?? chunk.reason.error ?? {}
        const msg = failure.message || `Provider returned finish error (${failure.code || 'unknown'})`
        const cls = classifyFailure({ error: msg, code: failure.code, status: failure.status })
        return {
          ...target,
          ok: false,
          latency_ms: Date.now() - startedAt,
          failure_kind: cls.category,
          ...(failure.code ? { code: failure.code } : {}),
          ...(failure.status ? { status: failure.status } : {}),
          error: String(msg).slice(0, 260),
        }
      }
      if (chunk?.type === 'finish' && chunk?.reason?.kind === 'aborted') {
        if (stoppedEarly || gotContent) break
        return {
          ...target,
          ok: false,
          latency_ms: Date.now() - startedAt,
          failure_kind: 'network_error',
          error: timedOut ? `Probe timeout after ${timeoutMs}ms` : 'Probe stream aborted by provider',
        }
      }
      if (['text-delta', 'reasoning-delta', 'text', 'delta'].includes(chunk?.type)) {
        gotContent = true
        stoppedEarly = true
        controller.abort(new Error('probe first-token received'))
        break
      }
      if (chunk?.type === 'finish') {
        gotContent = true
        break
      }
    }
    return { ...target, ok: true, latency_ms: Date.now() - startedAt }
  } catch (err) {
    if (stoppedEarly || gotContent) {
      return { ...target, ok: true, latency_ms: Date.now() - startedAt }
    }
    const msg = timedOut ? `Probe timeout after ${timeoutMs}ms` : String(err?.message ?? err)
    const cls = timedOut
      ? { category: 'network_error' }
      : classifyFailure({ error: msg, code: err?.code, status: err?.status })
    return {
      ...target,
      ok: false,
      latency_ms: Date.now() - startedAt,
      failure_kind: cls.category,
      ...(err?.code ? { code: err.code } : {}),
      ...(err?.status ? { status: err.status } : {}),
      error: msg.slice(0, 260),
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 并发探活候选模型并返回按速度排序的可用推荐列表。
 */
export async function probeCatalogModels({ llm, catalog, options = {} }) {
  if (!llm || typeof llm.stream !== 'function') {
    throw new Error('DeepSeek Harness llm service is unavailable in this host environment.')
  }
  const concurrency = Math.min(Math.max(Math.floor(Number(options.concurrency) || 4), 1), 8)
  const timeoutMs = Math.min(Math.max(Math.floor(Number(options.timeout_ms) || 12000), 2000), 45000)
  const { targets, preErrors } = selectProbeTargets(catalog, options)

  const probed = new Array(targets.length)
  let nextIdx = 0
  const workers = Array.from({ length: Math.min(concurrency, targets.length) }, async () => {
    while (nextIdx < targets.length) {
      const i = nextIdx++
      probed[i] = await probeSingleModel(llm, targets[i], timeoutMs)
    }
  })
  await Promise.all(workers)

  const results = [...probed.filter(Boolean), ...preErrors].sort((a, b) => {
    if (a.ok !== b.ok) return a.ok ? -1 : 1
    return a.latency_ms - b.latency_ms
  })
  const healthy = results.filter((r) => r.ok)
  return {
    probed_at: new Date().toISOString(),
    default: formatModelSelection(catalog?.default),
    total: results.length,
    available_count: healthy.length,
    recommended: healthy.map((r) => `${r.provider}/${r.model}`),
    results,
  }
}
