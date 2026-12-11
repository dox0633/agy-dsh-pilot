import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classifyFailure, extractErrorMessage } from '../plugin/lib/classifier.js'
import { buildFallbackQueue, pickHighestEffort, resolveEffort, resolveModelSpec } from '../plugin/lib/effort.js'

const SAMPLE_CATALOG = {
  default: { provider: 'alpha', model: 'model-pro', reasoningEffort: 'high' },
  groups: [
    {
      id: 'alpha',
      name: 'Alpha Cloud',
      models: [
        { id: 'model-pro', name: 'Model Pro', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] } },
      ],
    },
    {
      id: 'beta',
      name: 'Beta Hub',
      models: [
        { id: 'fast-v1', name: 'Fast V1', reasoning: { efforts: [{ id: 'light' }, { id: 'high' }, { id: 'extra_high' }] } },
        { id: 'plain-v1', name: 'Plain V1' },
      ],
    },
    {
      id: 'gamma',
      name: 'Gamma Gateway',
      models: [
        { id: 'reasoner', name: 'Reasoner', reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }] } },
        { id: 'toggle-only', name: 'Toggle Only', reasoning: { efforts: [{ id: 'off' }, { id: 'on' }] } },
      ],
    },
  ],
}

test('classifyFailure accurately distinguishes recoverable provider errors from user aborts and script errors', () => {
  assert.deepEqual(classifyFailure({ code: 'QUOTA_EXCEEDED', error: '额度已耗尽' }), { category: 'quota_exhausted', recoverable: true })
  assert.deepEqual(classifyFailure({ status: 402, error: 'Insufficient Start Plan balance' }), { category: 'quota_exhausted', recoverable: true })
  assert.deepEqual(classifyFailure({ error: '当前所有账号均无可用额度' }), { category: 'quota_exhausted', recoverable: true })
  assert.deepEqual(classifyFailure({ status: 429, error: 'Too Many Requests' }), { category: 'rate_limited', recoverable: true })
  assert.deepEqual(classifyFailure({ error: '触发限流，请稍后再试' }), { category: 'rate_limited', recoverable: true })
  assert.deepEqual(classifyFailure({ status: 401, error: 'invalid api key' }), { category: 'auth_failed', recoverable: true })
  assert.deepEqual(classifyFailure({ error: '404: {"type":"model_not_found","message":"is not supported by group"}' }), { category: 'model_unavailable', recoverable: true })
  assert.deepEqual(classifyFailure({ status: 503, error: 'Service temporarily unavailable' }), { category: 'network_error', recoverable: true })
  assert.deepEqual(classifyFailure({ turnEnd: { kind: 'aborted', reason: { kind: 'user' } } }), { category: 'user_aborted', recoverable: false })
  assert.deepEqual(classifyFailure({ error: 'TypeError: cannot read property foo' }), { category: 'other', recoverable: false })

  assert.equal(
    extractErrorMessage({ turnEnd: { kind: 'error', failure: { message: 'upstream failed' } } }),
    'upstream failed',
  )
})

test('resolveEffort supports high+ alignment across heterogeneous providers and strict validation for explicit names', () => {
  const alpha = resolveModelSpec(SAMPLE_CATALOG, 'alpha/model-pro')
  const betaFast = resolveModelSpec(SAMPLE_CATALOG, 'beta/fast-v1')
  const betaPlain = resolveModelSpec(SAMPLE_CATALOG, 'beta/plain-v1')
  const gammaReasoner = resolveModelSpec(SAMPLE_CATALOG, 'gamma/reasoner')
  const gammaToggle = resolveModelSpec(SAMPLE_CATALOG, 'gamma/toggle-only')

  assert.equal(pickHighestEffort(alpha), 'max')
  assert.equal(resolveEffort(alpha, 'high+'), 'max')
  assert.equal(resolveEffort(betaFast, 'high+'), 'extra_high')
  assert.equal(resolveEffort(gammaReasoner, 'high+'), 'high')
  assert.equal(resolveEffort(gammaToggle, 'high+'), 'on')
  assert.equal(resolveEffort(betaPlain, 'high+'), null)

  // 显式传不支持的具体档位名时，严格模式必须明确报错
  assert.throws(() => resolveEffort(gammaReasoner, 'max'), /does not support reasoning_effort "max"/)
  assert.throws(() => resolveEffort(betaPlain, 'high'), /does not expose configurable reasoning efforts/)
})

test('buildFallbackQueue deduplicates, aligns inherited high+ effort, and skips invalid entries gracefully', () => {
  const { queue, notes } = buildFallbackQueue(
    SAMPLE_CATALOG,
    ['alpha/model-pro', 'beta/fast-v1', 'gamma/reasoner', 'beta/plain-v1', 'ghost/missing', 'beta/fast-v1'],
    { primaryKey: 'alpha/model-pro', inheritedEffort: 'high+' },
  )

  assert.deepEqual(queue, [
    { provider: 'beta', model: 'fast-v1', reasoningEffort: 'extra_high' },
    { provider: 'gamma', model: 'reasoner', reasoningEffort: 'high' },
    { provider: 'beta', model: 'plain-v1' },
  ])
  assert.equal(notes.length, 1)
  assert.match(notes[0], /ghost\/missing/)
})
