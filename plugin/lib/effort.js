// 模型目录解析与跨渠道「高+」思考等级智能对齐引擎。

const HIGH_PLUS_ALIASES = new Set(['high+', 'highest', 'best', '高+'])
const HIGH_EFFORT_ORDER = ['max', 'ultra', 'xhigh', 'extrahigh', 'high', 'on']

export function normalizeKey(raw) {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_.-]+/g, '')
}

export function formatModelSelection(sel) {
  if (!sel?.provider || !sel?.model) return null
  return {
    provider: sel.provider,
    model: sel.model,
    reasoning_effort: sel.reasoningEffort ?? sel.reasoning_effort ?? null,
  }
}

export function flattenCatalog(catalog) {
  const groups = Array.isArray(catalog?.groups) ? catalog.groups : []
  const items = []
  for (const group of groups) {
    const provider = group?.id
    if (!provider) continue
    for (const model of group.models ?? []) {
      if (!model?.id) continue
      items.push({
        provider,
        provider_name: group.name ?? provider,
        model: model.id,
        name: model.name ?? model.id,
        reasoning_efforts: (model.reasoning?.efforts ?? []).map((e) => e.id),
        default_effort: model.reasoning?.defaultEffort ?? null,
        raw: model,
      })
    }
  }
  return items
}

/**
 * 精确或模糊解析模型规格（支持 "provider/model" 或唯一模型名）。
 */
export function resolveModelSpec(catalog, spec) {
  const raw = String(spec ?? '').trim()
  if (!raw) throw new Error('Model specifier must not be empty.')
  const flat = flattenCatalog(catalog)

  // 1. 精确匹配 "provider/model"（支持 model id 本身包含斜杠，如 openrouter/org/model）
  for (const item of flat) {
    if (`${item.provider}/${item.model}` === raw) return item
  }

  // 2. 大小写/分隔符宽松匹配
  const slashIdx = raw.indexOf('/')
  let providerFilter = null
  let modelPart = raw
  if (slashIdx > 0) {
    providerFilter = normalizeKey(raw.slice(0, slashIdx))
    modelPart = raw.slice(slashIdx + 1)
  }
  const wantKey = normalizeKey(modelPart)
  const hits = flat.filter((item) => {
    if (providerFilter && normalizeKey(item.provider) !== providerFilter) return false
    return normalizeKey(item.model) === wantKey || normalizeKey(item.name) === wantKey
  })

  if (hits.length === 1) return hits[0]
  if (hits.length > 1) {
    const names = hits.map((h) => `${h.provider}/${h.model}`).join(', ')
    throw new Error(`Ambiguous model "${raw}" matches multiple entries: ${names}. Specify exact "provider/model".`)
  }
  const sample = flat.slice(0, 12).map((h) => `${h.provider}/${h.model}`).join(', ')
  throw new Error(`Model "${raw}" not found in Harness catalog. Available sample: ${sample || 'none'}.`)
}

/**
 * 为指定模型挑选支持的最高「高+」思考档位；若模型不支持思考档位则返回 null。
 */
export function pickHighestEffort(entry) {
  const efforts = entry?.raw?.reasoning?.efforts ?? entry?.reasoning?.efforts ?? []
  if (!efforts.length) return null
  for (const targetRank of HIGH_EFFORT_ORDER) {
    const hit = efforts.find((e) => normalizeKey(e.id) === targetRank || normalizeKey(e.name) === targetRank)
    if (hit) return hit.id
  }
  return efforts.at(-1)?.id ?? null
}

export function isHighPlusAlias(effort) {
  return HIGH_PLUS_ALIASES.has(String(effort ?? '').trim().toLowerCase())
}

export function isHighTierEffort(effort) {
  return isHighPlusAlias(effort) || HIGH_EFFORT_ORDER.includes(normalizeKey(effort))
}

/**
 * 为主模型解析思考档位：
 * - 传入 "high+" / "highest" / "best" 时，自动对齐该模型最高档位（无档位则省略，不报错）；
 * - 传入具体字面档位（如 "high" / "low" / "max"）时，严格校验确保不静默丢弃。
 */
export function resolveEffort(entry, requested, { lenient = false } = {}) {
  if (requested == null || String(requested).trim() === '') return null
  if (isHighPlusAlias(requested)) return pickHighestEffort(entry)

  const efforts = entry?.raw?.reasoning?.efforts ?? entry?.reasoning?.efforts ?? []
  if (!efforts.length) {
    if (lenient) return null
    throw new Error(`Model "${entry.provider}/${entry.model}" does not expose configurable reasoning efforts.`)
  }
  const wantKey = normalizeKey(requested)
  const hit = efforts.find((e) => normalizeKey(e.id) === wantKey || normalizeKey(e.name) === wantKey)
  if (hit) return hit.id
  if (lenient) {
    return isHighTierEffort(requested) ? pickHighestEffort(entry) : null
  }
  const supported = efforts.map((e) => e.id).join(', ')
  throw new Error(`Model "${entry.provider}/${entry.model}" does not support reasoning_effort "${requested}". Supported: ${supported}.`)
}

/**
 * 解析备用模型队列，自动去重、跳过与主模型重复项，并按目标渠道无缝对齐思考档位。
 */
export function buildFallbackQueue(catalog, fallbackSpecs, { primaryKey, inheritedEffort, maxCount = 8 } = {}) {
  const queue = []
  const notes = []
  if (!Array.isArray(fallbackSpecs) || fallbackSpecs.length === 0) {
    return { queue, notes }
  }
  const seen = new Set()
  if (primaryKey) seen.add(primaryKey)

  for (const rawItem of fallbackSpecs.slice(0, maxCount)) {
    const spec = typeof rawItem === 'string'
      ? { model: rawItem }
      : (rawItem && typeof rawItem === 'object' ? rawItem : null)
    if (!spec?.model) continue
    try {
      const entry = resolveModelSpec(catalog, spec.model)
      const key = `${entry.provider}/${entry.model}`
      if (seen.has(key)) continue
      seen.add(key)
      const desiredEffort = spec.reasoning_effort ?? inheritedEffort ?? null
      const alignedEffort = resolveEffort(entry, desiredEffort, { lenient: true })
      queue.push({
        provider: entry.provider,
        model: entry.model,
        ...(alignedEffort != null ? { reasoningEffort: alignedEffort } : {}),
      })
    } catch (err) {
      notes.push(`Skipped fallback "${spec.model}": ${err?.message ?? err}`)
    }
  }
  return { queue, notes }
}
