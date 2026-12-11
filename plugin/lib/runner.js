// 核心任务调度与状态机：
// - 管理工作区、会话、模型选择（保护全局默认模型不被污染）
// - 监听 DSH 宿主事件流（session/event、agent/status、agent/error）
// - 实现竞态安全的同会话断额自动切模型续跑与完整切换审计轨迹

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { classifyFailure, extractErrorMessage } from './classifier.js'
import {
  buildFallbackQueue,
  flattenCatalog,
  formatModelSelection,
  isHighTierEffort,
  resolveEffort,
  resolveModelSpec,
} from './effort.js'
import { probeCatalogModels } from './prober.js'

const ACTIVE_STATES = new Set(['queued', 'running', 'waiting'])
const MAX_RUNS_IN_MEMORY = 120
const MAX_RECENT_EVENTS = 40
const QUIET_DELAY_MS = 900
const STATUS_ERROR_GRACE_MS = 60

export function pilotDataDir() {
  if (process.env.AGY_DSH_PILOT_HOME?.trim()) {
    return path.resolve(process.env.AGY_DSH_PILOT_HOME.trim())
  }
  return path.join(os.homedir(), '.agy-dsh-pilot')
}

export function normalizeDirPath(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return ''
  const expanded = raw.trim().replace(/^~(?=$|[\\/])/, os.homedir())
  const resolved = path.resolve(expanded)
  try {
    return fs.realpathSync(resolved)
  } catch {
    return resolved
  }
}

function contentToText(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function extractToolCalls(content) {
  if (!Array.isArray(content)) return []
  return content
    .filter((b) => b && typeof b === 'object' && b.type !== 'text' && b.type !== 'reasoning')
    .map((b) => ({ kind: b.type, name: b.name ?? b.toolName ?? 'tool' }))
}

function makeRequestId(sender) {
  const safeSender = String(sender ?? 'pilot').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 24) || 'pilot'
  return `agy-dsh-pilot.${safeSender}.${crypto.randomUUID()}`
}

export function createPilotRunner({ ctx, controller, registry, getServices, logger }) {
  const runs = new Map() // runId -> internal run state
  const waiters = new Map() // runId -> Set<() => void>
  const quietTimers = new Map() // sessionId -> Timeout
  const sessionEventSeq = new Map()
  let disposed = false

  // 保护 DSH 全局默认模型的串行队列：单会话切模型后自动还原原全局默认
  let modelLock = Promise.resolve()
  let activePicks = 0
  let savedDefault = null

  const logErr = (scope, err) => {
    try {
      logger?.error?.(`[agy-dsh-pilot] ${scope}: ${err?.stack ?? err}`)
    } catch { /* 忽略日志错误 */ }
  }

  const isActive = (run) => ACTIVE_STATES.has(run.state)

  function activeRunsFor(sessionId) {
    return [...runs.values()].filter((r) => r.sessionId === sessionId && isActive(r))
  }

  function receiversFor(sessionId) {
    return activeRunsFor(sessionId).filter((r) => r.sawPrompt && !r.switching)
  }

  function pushEvent(run, ev) {
    run.events.push({ at: new Date().toISOString(), ...ev })
    if (run.events.length > MAX_RECENT_EVENTS) {
      run.events.splice(0, run.events.length - MAX_RECENT_EVENTS)
    }
  }

  function wakeRun(run) {
    const set = waiters.get(run.id)
    if (!set) return
    for (const fn of [...set]) fn()
  }

  function persistSnapshot(run) {
    try {
      const dir = path.join(pilotDataDir(), 'runs')
      fs.mkdirSync(dir, { recursive: true })
      const file = path.join(dir, `${run.id}.json`)
      const tmp = `${file}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(toPublicRun(run, 10), null, 2), { mode: 0o600 })
      fs.renameSync(tmp, file)
    } catch { /* 快照落盘失败不阻断运行 */ }
  }

  function clearQuietTimer(sessionId) {
    const t = quietTimers.get(sessionId)
    if (t) {
      clearTimeout(t)
      quietTimers.delete(sessionId)
    }
  }

  function settleRun(run, state, extra = {}) {
    if (!isActive(run)) return
    Object.assign(run, extra, { state, endedAt: new Date().toISOString() })
    clearQuietTimer(run.sessionId)
    wakeRun(run)
    waiters.delete(run.id)
    persistSnapshot(run)
  }

  function toPublicRun(run, tail = 15) {
    return {
      run_id: run.id,
      session_id: run.sessionId,
      state: run.state,
      started_at: run.startedAt,
      ended_at: run.endedAt,
      message_preview: run.preview,
      final_text: run.finalText,
      error: run.error,
      turn_end: run.turnEnd,
      sender: run.sender,
      ...(run.model ? { model: run.model } : {}),
      ...(run.workspace ? { workspace: run.workspace } : {}),
      ...(run.cwd ? { cwd: run.cwd } : {}),
      ...(run.failureKind ? { failure_kind: run.failureKind, recoverable_by_model_switch: !!run.recoverable } : {}),
      ...(run.modelSwitches?.length ? { model_switches: run.modelSwitches } : {}),
      ...(run.fallbackQueue?.length ? { remaining_fallbacks: run.fallbackQueue.map((f) => `${f.provider}/${f.model}`) } : {}),
      ...(run.humanInterjections?.length ? { human_interjections: run.humanInterjections } : {}),
      ...(tail > 0 ? { recent_events: run.events.slice(-tail) } : {}),
    }
  }

  function rememberRun(run) {
    runs.set(run.id, run)
    persistSnapshot(run)
    if (runs.size <= MAX_RUNS_IN_MEMORY) return
    for (const [id, r] of runs) {
      if (!isActive(r)) {
        runs.delete(id)
        return
      }
    }
  }

  async function withPreservedDefault(fn) {
    const { agentDefaultModel } = getServices()
    if (typeof agentDefaultModel?.currentSelection !== 'function' || typeof agentDefaultModel?.saveSelection !== 'function') {
      return fn(null)
    }
    activePicks += 1
    const step = modelLock.then(async () => {
      savedDefault ??= agentDefaultModel.currentSelection()
      try {
        return await fn(savedDefault)
      } finally {
        await agentDefaultModel.saveSelection(savedDefault).catch((err) => logErr('restore default model', err))
      }
    }).finally(() => {
      activePicks -= 1
      if (activePicks === 0) savedDefault = null
    })
    modelLock = step.catch(() => {})
    return step
  }

  async function selectSessionModel(sessionId, pick) {
    if (!pick || typeof controller.selectModel !== 'function') {
      return null
    }
    const res = await withPreservedDefault(() => controller.selectModel({
      sessionId,
      provider: pick.provider,
      model: pick.model,
      ...(pick.reasoningEffort != null ? { reasoningEffort: pick.reasoningEffort } : {}),
    }))
    return formatModelSelection(res?.selected ?? pick)
  }

  async function readSessionActivity(sessionId) {
    if (typeof ctx.waterfall !== 'function') return []
    try {
      const items = await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
      return Array.isArray(items) ? items : []
    } catch {
      return []
    }
  }

  function scheduleQuietCheck(sessionId, delayMs = QUIET_DELAY_MS) {
    clearQuietTimer(sessionId)
    const timer = setTimeout(async () => {
      quietTimers.delete(sessionId)
      const list = receiversFor(sessionId).filter((r) => r.turnEnd || r.idleSeen)
      if (!list.length) return
      const items = await readSessionActivity(sessionId)
      if (items.length === 0) {
        for (const run of list) {
          if (!run.switching) settleRun(run, 'completed', { error: null })
        }
        return
      }
      if (receiversFor(sessionId).length > 0) {
        scheduleQuietCheck(sessionId, 2500)
      }
    }, delayMs)
    timer.unref?.()
    quietTimers.set(sessionId, timer)
  }

  async function checkOfficialBalanceEmpty() {
    const { accountController } = getServices()
    if (typeof accountController?.getBalance !== 'function') return null
    try {
      const b = await Promise.race([
        accountController.getBalance({ version: '1.0.0', locale: 'en', timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60 }),
        new Promise((r) => setTimeout(() => r(null), 4000)),
      ])
      if (b?.status !== 'ready') return null
      const wallets = [...(b.value ?? []), ...(b.bonusWallets ?? [])]
      if (wallets.some((w) => Number(w.balance) > 0)) return null
      return wallets.map((w) => `${w.currency} ${w.balance}`).join(', ') || '0'
    } catch {
      return null
    }
  }

  // 故障处理与同会话自动切模型续跑入口（同步防竞态锁定）
  function handleRunFailure(run, { errorText, turnEnd } = {}) {
    if (!isActive(run) || run.switching) return
    const te = turnEnd ?? run.turnEnd
    const resolvedErr = extractErrorMessage({ error: errorText ?? run.error, turnEnd: te })
    if (resolvedErr && !run.error) run.error = resolvedErr

    const cls = classifyFailure({ error: resolvedErr ?? run.error, turnEnd: te })
    run.failureKind = cls.category
    run.recoverable = cls.recoverable

    if (!disposed && cls.recoverable && Array.isArray(run.fallbackQueue) && run.fallbackQueue.length > 0) {
      // 必须在进入异步切换前同步清掉 quietTimer 并重置单轮标记，彻底杜绝 agent/status(idle) 提前误结
      run.switching = true
      run.sawPrompt = false
      run.turnEnd = null
      run.idleSeen = false
      run.state = 'queued'
      clearQuietTimer(run.sessionId)
      persistSnapshot(run)
      void executeFailover(run, cls.category, resolvedErr ?? run.error ?? '')
      return
    }

    settleRun(run, 'failed', {
      ...(resolvedErr ? { error: resolvedErr } : {}),
      failureKind: cls.category,
      recoverable: cls.recoverable,
    })
  }

  async function executeFailover(run, failureKind, errorText) {
    const fromModel = run.model ? `${run.model.provider}/${run.model.model}` : null
    const failedAttempts = []

    try {
      while (run.fallbackQueue?.length && !disposed && isActive(run)) {
        const nextPick = run.fallbackQueue.shift()
        const targetKey = `${nextPick.provider}/${nextPick.model}`
        if (fromModel && targetKey === fromModel) continue

        if (nextPick.provider === 'deepseek-account') {
          const empty = await checkOfficialBalanceEmpty()
          if (empty) {
            const msg = `Official account balance is empty (${empty})`
            failedAttempts.push(`${targetKey}: ${msg}`)
            run.modelSwitches.push({
              from: fromModel,
              to: targetKey,
              failure_kind: failureKind,
              status: 'skipped_empty_balance',
              error: msg,
              at: new Date().toISOString(),
            })
            continue
          }
        }

        try {
          const applied = await selectSessionModel(run.sessionId, nextPick)
          const toKey = applied ? `${applied.provider}/${applied.model}` : targetKey
          const record = {
            from: fromModel,
            to: toKey,
            reasoning_effort: applied?.reasoning_effort ?? nextPick.reasoningEffort ?? null,
            failure_kind: failureKind,
            status: 'switched',
            error: String(errorText || '').slice(0, 260),
            at: new Date().toISOString(),
          }
          run.model = applied ?? formatModelSelection(nextPick)
          run.modelSwitches.push(record)
          pushEvent(run, { type: 'model_switch', from: record.from, to: record.to, failure_kind: failureKind })

          run.requestId = makeRequestId(run.sender)
          run.sawPrompt = false
          run.turnEnd = null
          run.idleSeen = false
          run.error = null
          run.failureKind = null
          run.recoverable = false
          run.state = 'queued'
          persistSnapshot(run)

          const brief = record.error ? `（${record.error.slice(0, 120)}）` : ''
          const continueMsg = `[AGY Pilot 自动切模型续跑] 原模型 (${record.from ?? 'unknown'}) 因 ${failureKind} 中断${brief}，已原地切换为 ${record.to}${record.reasoning_effort ? ` (reasoning: ${record.reasoning_effort})` : ''}。请基于当前会话上下文与工作区已有进度，继续完成上一条指令中尚未完成的部分，不要重复已完成步骤。`

          // 必须在调 controller.prompt 之前释放 switching 标志，防止同步发射的新轮事件被跳过
          run.switching = false
          await controller.prompt({
            sessionId: run.sessionId,
            requestId: run.requestId,
            content: [{ type: 'text', text: continueMsg }],
            mode: 'followup',
          })
          persistSnapshot(run)
          return
        } catch (err) {
          run.switching = true
          const msg = String(err?.message ?? err)
          failedAttempts.push(`${targetKey}: ${msg}`)
          run.modelSwitches.push({
            from: fromModel,
            to: targetKey,
            failure_kind: failureKind,
            status: 'switch_failed',
            error: msg.slice(0, 260),
            at: new Date().toISOString(),
          })
          logErr('model failover', err)
        }
      }

      run.switching = false
      const finalError = failedAttempts.length
        ? `${errorText || failureKind} (all fallback models failed: ${failedAttempts.join('; ')})`
        : (errorText || run.error || failureKind)
      settleRun(run, 'failed', {
        error: finalError,
        failureKind,
        recoverable: true,
      })
    } catch (err) {
      run.switching = false
      logErr('failover unexpected', err)
      settleRun(run, 'failed', {
        error: String(err?.message ?? err),
        failureKind,
        recoverable: true,
      })
    }
  }

  // --- 订阅 DSH 宿主事件 ---
  const unsubEvents = []
  if (typeof ctx.on === 'function') {
    const offSession = ctx.on('session/event', (session, event) => {
      if (!session?.id || !event?.type) return
      const sid = session.id
      const data = event.data ?? {}
      sessionEventSeq.set(sid, (sessionEventSeq.get(sid) ?? 0) + 1)

      if (event.type === 'user/message') {
        const rpcId = data.source?.rpcId
        const active = activeRunsFor(sid)
        const matched = rpcId ? active.find((r) => r.requestId === rpcId) : null
        if (matched) {
          matched.sawPrompt = true
          matched.state = 'running'
          matched.idleSeen = false
          pushEvent(matched, { type: 'prompt_admitted' })
          persistSnapshot(matched)
        } else if (data.source?.kind === 'user') {
          const humanText = contentToText(data.message?.content ?? data.content)
          for (const r of active.filter((x) => x.sawPrompt && !x.switching)) {
            if (humanText) {
              r.humanInterjections.push({ text: humanText.slice(0, 400), at: new Date().toISOString() })
              pushEvent(r, { type: 'human_interjection', text: humanText.slice(0, 200) })
            }
          }
        }
        return
      }

      const receivers = receiversFor(sid)
      if (!receivers.length) return

      if (event.type === 'assistant/message') {
        const content = data.message?.content
        const text = contentToText(content)
        const tools = extractToolCalls(content)
        for (const run of receivers) {
          for (const t of tools) pushEvent(run, { type: 'tool_call', name: t.name })
          if (text) {
            run.finalText = text
            pushEvent(run, { type: 'assistant_text', preview: text.slice(0, 200) })
          }
        }
        return
      }

      if (event.type === 'tool/result') {
        for (const run of receivers) {
          pushEvent(run, { type: 'tool_result', status: data.status ?? (data.error ? 'error' : 'ok') })
        }
        return
      }

      if (event.type === 'turn/end') {
        const reason = data.reason ?? null
        for (const run of receivers) {
          run.turnEnd = reason
          persistSnapshot(run)
        }
        if (reason?.kind && reason.kind !== 'completed') {
          for (const run of receivers) handleRunFailure(run, { turnEnd: reason })
        } else {
          scheduleQuietCheck(sid, QUIET_DELAY_MS)
        }
      }
    })
    if (typeof offSession === 'function') unsubEvents.push(offSession)

    const offStatus = ctx.on('agent/status', ({ agent, status } = {}) => {
      if (!agent?.id) return
      const sid = agent.id
      const receivers = receiversFor(sid)
      if (!receivers.length) return

      for (const run of receivers) {
        if (status === 'running') {
          run.state = 'running'
        } else if (status === 'waiting') {
          run.state = 'waiting'
          pushEvent(run, { type: 'waiting_for_user' })
          persistSnapshot(run)
          wakeRun(run)
        } else if (status === 'error') {
          if (run.fallbackQueue?.length && !run.error && !run.turnEnd) {
            const t = setTimeout(() => handleRunFailure(run), STATUS_ERROR_GRACE_MS)
            t.unref?.()
          } else {
            handleRunFailure(run)
          }
        } else if (status === 'idle') {
          run.idleSeen = true
        }
      }

      if (status === 'idle' && receivers.some((r) => !r.switching)) {
        scheduleQuietCheck(sid, 0)
      }
    })
    if (typeof offStatus === 'function') unsubEvents.push(offStatus)

    const offErr = ctx.on('agent/error', ({ agent, error } = {}) => {
      if (!agent?.id) return
      const msg = String(error?.message ?? error ?? '')
      for (const run of receiversFor(agent.id)) {
        run.error = msg
        pushEvent(run, { type: 'agent_error', message: msg.slice(0, 200) })
      }
    })
    if (typeof offErr === 'function') unsubEvents.push(offErr)
  }

  // --- 对外公开控制方法 ---

  async function listWorkspaces() {
    const raw = (await registry.list?.()) ?? []
    return raw.map((w) => ({
      id: w.id,
      path: w.path,
      title: w.title ?? path.basename(w.path ?? ''),
      session_count: Array.isArray(w.sessionIds) ? w.sessionIds.length : 0,
    }))
  }

  async function ensureWorkspace({ path: rawPath, title, create_dir = true } = {}) {
    if (!rawPath || !String(rawPath).trim()) throw new Error('path is required.')
    const expanded = String(rawPath).trim().replace(/^~(?=$|[\\/])/, os.homedir())
    const abs = path.resolve(expanded)
    if (create_dir) fs.mkdirSync(abs, { recursive: true })
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      throw new Error(`Directory does not exist: ${abs}`)
    }
    const canonical = normalizeDirPath(abs)
    const existing = await registry.resolveByPath?.(canonical).catch(() => undefined)
    if (existing) {
      if (title?.trim() && typeof existing.setTitle === 'function' && existing.title !== title.trim()) {
        await existing.setTitle(title.trim())
      }
      return { id: existing.id, path: existing.path, title: existing.title, created: false }
    }
    const created = await registry.create(canonical, title?.trim() || path.basename(canonical))
    return { id: created.id, path: created.path, title: created.title, created: true }
  }

  async function listModels() {
    if (typeof controller.modelCatalog !== 'function') {
      throw new Error('This DeepSeek Harness build does not expose modelCatalog.')
    }
    const catalog = await controller.modelCatalog()
    return {
      default: formatModelSelection(catalog?.default),
      models: flattenCatalog(catalog).map(({ raw: _raw, ...rest }) => rest),
      ...(catalog?.failures?.length ? { failures: catalog.failures } : {}),
    }
  }

  async function probeModels(options = {}) {
    if (typeof controller.modelCatalog !== 'function') {
      throw new Error('This DeepSeek Harness build does not expose modelCatalog.')
    }
    const { llm } = getServices()
    const catalog = await controller.modelCatalog()
    return probeCatalogModels({ llm, catalog, options })
  }

  async function dispatch({
    message,
    session_id,
    cwd,
    workspace_id,
    title,
    model,
    reasoning_effort,
    fallback_models,
    mode = 'followup',
    sender = 'antigravity',
    team,
  } = {}) {
    if (!message || !String(message).trim()) throw new Error('message is required.')
    if (mode !== 'followup' && mode !== 'steer') throw new Error('mode must be "followup" or "steer".')

    const archived = new Set(registry.archivedSessionIds ?? [])
    if (session_id && archived.has(session_id)) {
      throw new Error(`Session ${session_id} is archived. Unarchive it in Harness or start a new session.`)
    }
    if (!session_id && !cwd && !workspace_id) {
      throw new Error('A new session requires cwd or workspace_id, or pass session_id to continue an existing session.')
    }

    // 解析主模型与思考档位（在创建会话前校验，避免留下空会话）
    const catalog = typeof controller.modelCatalog === 'function' ? await controller.modelCatalog() : null
    let primaryPick = null
    if (model != null || reasoning_effort != null) {
      if (!catalog) throw new Error('Model selection requires modelCatalog support in Harness.')
      let entry = null
      if (model != null) {
        entry = resolveModelSpec(catalog, model)
      } else {
        const cur = catalog.default
        if (!cur?.provider || !cur?.model) throw new Error('No default model active in Harness; pass model explicitly.')
        entry = resolveModelSpec(catalog, `${cur.provider}/${cur.model}`)
      }
      const effort = resolveEffort(entry, reasoning_effort, { lenient: false })
      primaryPick = {
        provider: entry.provider,
        model: entry.model,
        ...(effort != null ? { reasoningEffort: effort } : {}),
      }
    }

    // 创建或复用工作区与会话
    let sid = session_id
    let wsInfo = null
    let resolvedCwd = cwd ? normalizeDirPath(cwd) : null

    if (!sid) {
      if (workspace_id) {
        const found = registry.get?.(workspace_id)
        if (!found) throw new Error(`Workspace not found: ${workspace_id}`)
        wsInfo = { id: found.id, path: found.path, title: found.title }
        resolvedCwd = found.path
      } else {
        wsInfo = await ensureWorkspace({ path: cwd, create_dir: true })
        resolvedCwd = wsInfo.path
      }
      const created = await controller.create({ workspaceId: wsInfo.id })
      sid = created.sessionId
      if (title?.trim() && typeof controller.rename === 'function') {
        await controller.rename({ sessionId: sid, title: title.trim() }).catch((err) => logErr('rename session', err))
      }
    } else if (title?.trim() && typeof controller.rename === 'function') {
      await controller.rename({ sessionId: sid, title: title.trim() }).catch((err) => logErr('rename session', err))
    }

    // 应用主模型（保护用户原全局默认模型）
    let activeModel = null
    if (primaryPick) {
      activeModel = await selectSessionModel(sid, primaryPick)
    } else if (catalog?.default) {
      activeModel = formatModelSelection(catalog.default)
    }

    // 可选开启/关闭 Agent Teams（若当前 DSH 版本支持）
    if (team != null) {
      const { agentTeams, agents } = getServices()
      if (typeof agentTeams?.setEnabled !== 'function' || typeof agents?.get !== 'function') {
        throw new Error('This Harness version does not support per-session Agent Teams.')
      }
      const live = agents.get(sid)
      if (live) await agentTeams.setEnabled(live, Boolean(team))
    }

    // 解析备用模型链并自动继承对齐高+思考档位
    const primaryKey = activeModel ? `${activeModel.provider}/${activeModel.model}` : null
    const inheritedEffort = reasoning_effort ?? (isHighTierEffort(activeModel?.reasoning_effort) ? 'high+' : null)
    const { queue: fallbackQueue, notes: fallbackNotes } = catalog
      ? buildFallbackQueue(catalog, fallback_models, { primaryKey, inheritedEffort })
      : { queue: [], notes: [] }

    const run = {
      id: `prun-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      sessionId: sid,
      requestId: makeRequestId(sender),
      sender,
      mode,
      state: 'queued',
      sawPrompt: false,
      switching: false,
      idleSeen: false,
      startedAt: new Date().toISOString(),
      endedAt: null,
      preview: String(message).slice(0, 200),
      finalText: null,
      turnEnd: null,
      error: null,
      failureKind: null,
      recoverable: false,
      model: activeModel,
      workspace: wsInfo,
      cwd: resolvedCwd,
      fallbackQueue,
      modelSwitches: [],
      humanInterjections: [],
      events: [],
    }
    rememberRun(run)

    const promptText = String(message)
    controller.prompt({
      sessionId: sid,
      requestId: run.requestId,
      content: [{ type: 'text', text: promptText }],
      mode,
    }).catch((err) => {
      handleRunFailure(run, { errorText: String(err?.message ?? err) })
    })

    return {
      ...toPublicRun(run, 5),
      ...(fallbackQueue.length ? { fallback_models: fallbackQueue.map((f) => `${f.provider}/${f.model}`) } : {}),
      ...(fallbackNotes.length ? { fallback_note: fallbackNotes.join(' ') } : {}),
    }
  }

  function getRunStatus({ run_id, tail = 15 } = {}) {
    const run = runs.get(run_id)
    if (!run) throw new Error(`Unknown run_id: ${run_id}`)
    return toPublicRun(run, tail)
  }

  async function waitRun({ run_id, timeout_s = 120 } = {}) {
    const run = runs.get(run_id)
    if (!run) throw new Error(`Unknown run_id: ${run_id}`)
    const clampedSec = Math.min(Math.max(Number(timeout_s) || 120, 1), 3600)
    const deadline = Date.now() + clampedSec * 1000

    while (isActive(run) && run.state !== 'waiting' && !disposed && Date.now() < deadline) {
      const leftMs = Math.max(10, deadline - Date.now())
      await new Promise((resolve) => {
        let done = false
        const finish = () => {
          if (done) return
          done = true
          clearTimeout(timer)
          waiters.get(run.id)?.delete(finish)
          resolve()
        }
        const timer = setTimeout(finish, Math.min(leftMs, 5000))
        timer.unref?.()
        if (!waiters.has(run.id)) waiters.set(run.id, new Set())
        waiters.get(run.id).add(finish)
      })
    }

    return {
      ...toPublicRun(run, run.state === 'completed' ? 0 : 10),
      timed_out: isActive(run) && run.state !== 'waiting',
      ...(run.state === 'waiting' ? { needs_user_in_harness: true } : {}),
    }
  }

  async function readSession({ session_id, last = 12 } = {}) {
    if (!session_id) throw new Error('session_id is required.')
    const limit = Math.min(Math.max(Math.floor(Number(last) || 12), 1), 60)
    let rawEvents = []
    if (typeof controller.events === 'function') {
      const res = await controller.events({ address: { sessionId: session_id } })
      rawEvents = (res?.records ?? []).map((r) => r?.event ?? r).filter(Boolean)
    } else if (typeof controller.inspect === 'function') {
      const res = await controller.inspect(session_id)
      rawEvents = res?.events ?? []
    }
    const messages = []
    for (const ev of rawEvents) {
      if (ev.type === 'user/message') {
        const text = contentToText(ev.data?.message?.content ?? ev.data?.content)
        messages.push({ role: 'user', time: ev.timestamp ?? null, text })
      } else if (ev.type === 'assistant/message') {
        const content = ev.data?.message?.content
        const text = contentToText(content)
        const tools = extractToolCalls(content).map((t) => t.name)
        messages.push({ role: 'assistant', time: ev.timestamp ?? null, text, ...(tools.length ? { tools } : {}) })
      }
    }
    return {
      session_id,
      total_messages: messages.length,
      messages: messages.slice(-limit),
    }
  }

  async function cancelRun({ run_id, session_id } = {}) {
    const run = run_id ? runs.get(run_id) : null
    const sid = run?.sessionId ?? session_id
    if (!sid) throw new Error('run_id or session_id is required.')
    for (const r of activeRunsFor(sid)) {
      r.fallbackQueue = []
      r.switching = false
    }
    if (typeof registry.stopSessionActivity === 'function') {
      await registry.stopSessionActivity(sid).catch((err) => logErr('stopSessionActivity', err))
    } else if (typeof controller.cancel === 'function') {
      await Promise.resolve(controller.cancel({ sessionId: sid })).catch((err) => logErr('cancel', err))
    }
    for (const r of activeRunsFor(sid)) {
      settleRun(r, 'cancelled', { error: null })
    }
    return {
      session_id: sid,
      cancelled: true,
      ...(run ? { run: toPublicRun(run, 0) } : {}),
    }
  }

  function dispose() {
    disposed = true
    for (const t of quietTimers.values()) clearTimeout(t)
    quietTimers.clear()
    for (const off of unsubEvents) {
      try { off() } catch { /* 忽略 */ }
    }
    for (const set of waiters.values()) {
      for (const fn of [...set]) fn()
    }
    waiters.clear()
  }

  return {
    listWorkspaces,
    ensureWorkspace,
    listModels,
    probeModels,
    dispatch,
    getRunStatus,
    waitRun,
    readSession,
    cancelRun,
    dispose,
  }
}
