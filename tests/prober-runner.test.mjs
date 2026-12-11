import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { apply } from '../plugin/lib/index.js'
import { hostApi, readRuntimeInfo } from '../src/client.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function bootMockHost({ llmStream, selectDelayMs = 0 } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pilot-host-'))
  const wsDir = path.join(tmpDir, 'workspace')
  fs.mkdirSync(wsDir, { recursive: true })
  const pilotHome = path.join(tmpDir, 'pilot-home')

  process.env.AGY_DSH_PILOT_HOME = pilotHome
  process.env.AGY_DSH_PILOT_AUTO_SETUP = '0'
  process.env.AGY_DSH_PILOT_PORT = '0'

  const handlers = {}
  const disposers = []
  const calls = { create: [], prompt: [], selectModel: [], cancel: [], stream: [] }
  const workspaces = []
  let defaultModel = { provider: 'provA', model: 'main-pro', reasoningEffort: 'max' }

  const groups = [
    { id: 'provA', name: 'Provider A', models: [{ id: 'main-pro', name: 'Main Pro', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] } }, { id: 'quota-dead', name: 'Quota Dead' }] },
    { id: 'provB', name: 'Provider B', models: [{ id: 'backup-fast', name: 'Backup Fast', reasoning: { efforts: [{ id: 'light' }, { id: 'high' }, { id: 'extra_high' }] } }] },
    { id: 'provC', name: 'Provider C', models: [{ id: 'backup-hi', name: 'Backup Hi', reasoning: { efforts: [{ id: 'off' }, { id: 'high' }] } }] },
  ]

  const llm = {
    stream: (opts) => {
      calls.stream.push(opts)
      return llmStream ? llmStream(opts) : (async function* () { yield { type: 'text-delta', text: 'OK' } })()
    },
  }

  const agentDefaultModel = {
    currentSelection: () => ({ ...defaultModel }),
    saveSelection: async (sel) => { if (sel) defaultModel = { ...sel } },
  }

  const ctx = {
    on: (ev, fn) => {
      (handlers[ev] ??= []).push(fn)
      return () => { handlers[ev] = (handlers[ev] ?? []).filter((f) => f !== fn) }
    },
    effect: (fn) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') disposers.push(cleanup)
    },
    waterfall: async () => [],
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    inject: (deps, fn) => {
      const pool = { llm, agentDefaultModel }
      if (deps.every((d) => pool[d])) fn({ effect: (f) => { const c = f(); if (c) disposers.push(c) }, ...pool })
    },
    workspaceRegistry: {
      list: () => workspaces,
      get: (id) => workspaces.find((w) => w.id === id),
      archivedSessionIds: [],
      resolveByPath: async (p) => workspaces.find((w) => w.path === p),
      create: async (p, title) => {
        const w = { id: `ws-${workspaces.length + 1}`, path: p, title: title ?? path.basename(p), sessionIds: [], setTitle: async function (t) { this.title = t } }
        workspaces.push(w)
        return w
      },
      stopSessionActivity: async (sid) => { calls.cancel.push(sid) },
    },
    sessionController: {
      create: async (r) => { calls.create.push(r); return { sessionId: `sess-${calls.create.length}` } },
      prompt: async (r) => { calls.prompt.push(r); return { accepted: true } },
      rename: async (r) => ({ title: r.title }),
      modelCatalog: async () => ({ default: { ...defaultModel }, groups }),
      selectModel: async ({ sessionId, provider, model, reasoningEffort }) => {
        if (selectDelayMs) await sleep(selectDelayMs)
        const selected = { provider, model, reasoningEffort: reasoningEffort ?? null }
        calls.selectModel.push({ sessionId, ...selected })
        // 模拟真实 DSH 行为：selectModel 会副作用改写全局默认模型，验证插件会自动还原
        defaultModel = { ...selected }
        return { selected }
      },
      inspect: async () => ({ events: [] }),
    },
  }

  apply(ctx)
  const emit = (ev, ...args) => (handlers[ev] ?? []).forEach((fn) => fn(...args))
  const waitReady = async () => {
    for (let i = 0; i < 40; i++) {
      try {
        readRuntimeInfo()
        return
      } catch {
        await sleep(25)
      }
    }
    throw new Error('runtime.json was not written in time')
  }
  const close = () => {
    for (const fn of disposers) { try { fn() } catch { /* 忽略 */ } }
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
  return { wsDir, emit, calls, waitReady, close, getDefaultModel: () => ({ ...defaultModel }) }
}

const sessionEvents = (id) => ({
  userMessage: (rpcId) => ['session/event', { id }, { type: 'user/message', data: { source: { kind: 'user', rpcId } } }],
  assistantText: (text) => ['session/event', { id }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } }],
  turnEnd: (reason) => ['session/event', { id }, { type: 'turn/end', data: { reason: typeof reason === 'string' ? { kind: reason } : reason } }],
  error: (msg) => ['agent/error', { agent: { id }, error: new Error(msg) }],
  status: (status) => ['agent/status', { agent: { id }, status }],
})

test('HTTP host enforces Bearer token auth and reports health', async (t) => {
  const h = bootMockHost()
  t.after(h.close)
  await h.waitReady()

  const rt = readRuntimeInfo()
  // 无 Token 请求必须返回 401
  const statusCode = await new Promise((resolve, reject) => {
    const req = http.request({ hostname: rt.host, port: rt.port, path: '/health', method: 'GET' }, (res) => {
      res.resume()
      resolve(res.statusCode)
    })
    req.on('error', reject)
    req.end()
  })
  assert.equal(statusCode, 401)

  const health = await hostApi.health()
  assert.equal(health.ok, true)
  assert.equal(health.name, 'agy-dsh-pilot')
  assert.ok(health.features.includes('probe_models'))
  assert.ok(health.features.includes('model_failover'))
})

test('probe_models detects finish(error), aborts on first token, and ranks fastest healthy models first', async (t) => {
  const aborted = []
  const h = bootMockHost({
    llmStream: async function* (opts) {
      assert.equal(opts.system, 'You are a concise assistant.')
      opts.signal?.addEventListener('abort', () => aborted.push(`${opts.provider}/${opts.model}`))
      if (opts.model === 'backup-fast') {
        await sleep(15)
        yield { type: 'text-delta', text: 'OK' }
        await sleep(60)
        yield { type: 'finish', reason: { kind: 'completed' } }
        return
      }
      if (opts.model === 'main-pro') {
        await sleep(75)
        yield { type: 'text-delta', text: 'OK' }
        return
      }
      if (opts.model === 'quota-dead') {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA_EXCEEDED', status: 402, message: '本月额度已用尽' } } }
        return
      }
      throw Object.assign(new Error('model not found'), { status: 404 })
    },
  })
  t.after(h.close)
  await h.waitReady()

  const probe = await hostApi.probeModels({
    models: ['provA/main-pro', 'provA/quota-dead', 'provB/backup-fast', 'provC/backup-hi'],
    concurrency: 4,
    timeout_ms: 5000,
  })
  assert.equal(probe.total, 4)
  assert.equal(probe.available_count, 2)
  assert.deepEqual(probe.recommended, ['provB/backup-fast', 'provA/main-pro'])
  assert.equal(probe.results.find((r) => r.model === 'quota-dead').failure_kind, 'quota_exhausted')
  assert.equal(probe.results.find((r) => r.model === 'backup-hi').failure_kind, 'model_unavailable')
  assert.ok(aborted.includes('provB/backup-fast'))
})

test('mid-run quota exhaustion seamlessly switches same session to fallback with aligned high+ effort even when idle fires immediately', async (t) => {
  // 模拟真实 DSH 竞态：selectModel 耗时 100ms 且 turn/end(error) 后立刻触发 agent/status(idle)
  const h = bootMockHost({ selectDelayMs: 100 })
  t.after(h.close)
  await h.waitReady()

  const dispatched = await hostApi.dispatch({
    cwd: h.wsDir,
    title: '策略联调测试',
    model: 'provA/main-pro',
    reasoning_effort: 'high+',
    fallback_models: ['provB/backup-fast', 'provC/backup-hi'],
    message: '执行全量单因子回测',
  })
  assert.equal(dispatched.model.provider, 'provA')
  assert.equal(dispatched.model.reasoning_effort, 'max')
  // 全局默认模型未被污染
  assert.equal(h.getDefaultModel().provider, 'provA')

  const sid = dispatched.session_id
  const ev = sessionEvents(sid)
  const waitPromise = hostApi.wait({ run_id: dispatched.run_id, timeout_s: 10 })

  // 第 1 轮在 provA/main-pro 上断额，紧接着立即触发 status(idle)
  h.emit(...ev.userMessage(h.calls.prompt[0].requestId))
  h.emit(...ev.error('Insufficient Start Plan balance'))
  h.emit(...ev.turnEnd({ kind: 'error', failure: { code: 'QUOTA_EXCEEDED', message: '无可用额度' } }))
  h.emit(...ev.status('idle'))

  for (let i = 0; i < 60 && h.calls.prompt.length < 2; i++) await sleep(20)
  assert.equal(h.calls.prompt.length, 2)
  assert.equal(h.calls.prompt[1].sessionId, sid)
  assert.match(h.calls.prompt[1].content[0].text, /AGY Pilot 自动切模型续跑.*provA\/main-pro.*provB\/backup-fast/)
  // 验证备用模型自动继承并对齐到 provB 的最高思考档位 extra_high
  assert.equal(h.calls.selectModel.at(-1).provider, 'provB')
  assert.equal(h.calls.selectModel.at(-1).reasoningEffort, 'extra_high')

  // 第 2 轮在 provB/backup-fast 上完成
  h.emit(...ev.userMessage(h.calls.prompt[1].requestId))
  h.emit(...ev.assistantText('回测完成：年化收益 21.4%，最大回撤 6.8%，无未来函数。'))
  h.emit(...ev.turnEnd('completed'))
  h.emit(...ev.status('idle'))

  const done = await waitPromise
  assert.equal(done.state, 'completed')
  assert.equal(done.model.provider, 'provB')
  assert.equal(done.model.model, 'backup-fast')
  assert.equal(done.model.reasoning_effort, 'extra_high')
  assert.match(done.final_text, /最大回撤 6\.8%/)
  assert.equal(done.model_switches.length, 1)
  assert.equal(done.model_switches[0].failure_kind, 'quota_exhausted')
  assert.equal(done.model_switches[0].status, 'switched')
})

test('user-aborted turn never triggers automatic model failover', async (t) => {
  const h = bootMockHost()
  t.after(h.close)
  await h.waitReady()

  const dispatched = await hostApi.dispatch({
    cwd: h.wsDir,
    model: 'provA/main-pro',
    fallback_models: ['provB/backup-fast'],
    message: '手动中止测试',
  })
  const ev = sessionEvents(dispatched.session_id)
  const waitPromise = hostApi.wait({ run_id: dispatched.run_id, timeout_s: 5 })

  h.emit(...ev.userMessage(h.calls.prompt[0].requestId))
  h.emit(...ev.turnEnd({ kind: 'aborted', reason: { kind: 'user' } }))

  const done = await waitPromise
  assert.equal(done.state, 'failed')
  assert.equal(done.failure_kind, 'user_aborted')
  assert.equal(done.recoverable_by_model_switch, false)
  assert.equal(h.calls.prompt.length, 1)
})
