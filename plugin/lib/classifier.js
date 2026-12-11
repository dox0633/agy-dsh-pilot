// 故障归因引擎：把 DSH 宿主或上游渠道返回的异常归一化为可决策的故障分类。

const QUOTA_CODES = new Set([
  'QUOTA',
  'QUOTA_EXCEEDED',
  'ACCOUNT_QUOTA',
  'INSUFFICIENT_QUOTA',
  'INSUFFICIENT_BALANCE',
])

const RATE_CODES = new Set(['RATE_LIMIT', 'RATE_LIMITED', 'TOO_MANY_REQUESTS'])
const AUTH_CODES = new Set(['AUTH', 'MISSING_CREDENTIAL', 'PERMISSION_DENIED', 'UNAUTHORIZED', 'FORBIDDEN'])
const MISSING_MODEL_CODES = new Set(['NOT_FOUND', 'MODEL_NOT_FOUND', 'UNSUPPORTED_MODEL', 'NO_CANDIDATE'])
const NETWORK_CODES = new Set(['TIMEOUT', 'TRANSPORT', 'SERVER', 'EMPTY_RESPONSE', 'OVERLOADED', 'SERVICE_UNAVAILABLE'])

const QUOTA_RE = /insufficient\s+(?:[\w-]+\s+){0,3}(?:balance|quota|credit|funds)|quota\s*(?:exceeded|exhausted|limit|depleted)|out\s+of\s+(?:quota|credits?)|credit\s*(?:exhausted|insufficient)|(?:无可用|没有可用)(?:额度|余额|积分)|(?:额度|余额|积分|配额).{0,6}(?:不足|耗尽|用尽|已满|已用完|超限)/i
const RATE_RE = /rate\s*limit|too\s+many\s+requests|throttl|限流|请求过于频繁|超额使用|频率超限/i
const AUTH_RE = /unauthorized|invalid\s+api\s*key|authentication\s+failed|missing_credential|no\s+usable\s+credential|未登录|密钥无效|鉴权失败|认证失败/i
const MISSING_MODEL_RE = /(?:^|\D)404(?:\D|$)|model[\s_-]*not[\s_-]*found|does\s+not\s+exist|unknown\s+model|is\s+not\s+supported\s+by|未知模型|没有.*可用候选|模型不可用|已下线/i
const NETWORK_RE = /timeout|timed\s*out|etimedout|econnreset|econnrefused|bad\s+gateway|service\s+unavailable|overloaded|empty\s+(?:model\s+)?response|网络繁忙|上游.*错误|(?:^|\D)50[0234](?:\D|$)/i

/**
 * 提取错误文本（从直传异常与 turnEnd 结构体中按优先级提取）。
 */
export function extractErrorMessage({ error, turnEnd } = {}) {
  const errNode = turnEnd?.failure ?? turnEnd?.error ?? null
  const parts = [
    typeof error === 'string' ? error : error?.message,
    errNode?.message,
    typeof turnEnd?.message === 'string' ? turnEnd.message : null,
    typeof turnEnd?.reason?.message === 'string' ? turnEnd.reason.message : null,
  ].filter((item) => typeof item === 'string' && item.trim().length > 0)
  return parts[0]?.trim() ?? null
}

/**
 * 将执行失败归类为标准枚举，判断该故障是否适合通过同会话切换备用模型恢复。
 *
 * 返回：
 * - category: 'user_aborted' | 'quota_exhausted' | 'rate_limited' | 'auth_failed'
 *           | 'model_unavailable' | 'network_error' | 'other'
 * - recoverable: boolean（true 表示可自动或由总指挥切换备用模型续跑）
 */
export function classifyFailure({ error, turnEnd, code, status } = {}) {
  if (turnEnd?.kind === 'aborted' && turnEnd?.reason?.kind === 'user') {
    return { category: 'user_aborted', recoverable: false }
  }

  const errNode = turnEnd?.failure ?? turnEnd?.error ?? null
  const normCode = String(code ?? errNode?.code ?? '').trim().toUpperCase()
  const parsedStatus = Number(status ?? errNode?.status)
  const httpStatus = Number.isFinite(parsedStatus) && parsedStatus >= 100 ? parsedStatus : null

  const combinedText = [
    typeof error === 'string' ? error : error?.message,
    errNode?.message,
    typeof turnEnd?.message === 'string' ? turnEnd.message : null,
    typeof turnEnd?.reason?.message === 'string' ? turnEnd.reason.message : null,
  ].filter((v) => typeof v === 'string' && v.trim()).join(' | ')

  if (QUOTA_CODES.has(normCode) || httpStatus === 402 || QUOTA_RE.test(combinedText)) {
    return { category: 'quota_exhausted', recoverable: true }
  }
  if (RATE_CODES.has(normCode) || httpStatus === 429 || RATE_RE.test(combinedText)) {
    return { category: 'rate_limited', recoverable: true }
  }
  if (AUTH_CODES.has(normCode) || httpStatus === 401 || httpStatus === 403 || AUTH_RE.test(combinedText)) {
    return { category: 'auth_failed', recoverable: true }
  }
  if (MISSING_MODEL_CODES.has(normCode) || httpStatus === 404 || MISSING_MODEL_RE.test(combinedText)) {
    return { category: 'model_unavailable', recoverable: true }
  }
  if (NETWORK_CODES.has(normCode) || [500, 502, 503, 504, 529].includes(httpStatus) || NETWORK_RE.test(combinedText)) {
    return { category: 'network_error', recoverable: true }
  }
  return { category: 'other', recoverable: false }
}
