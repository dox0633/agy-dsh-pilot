#!/usr/bin/env node
// agy-dsh-pilot 标准 MCP Server（JSON-RPC 2.0 over stdio，零外部依赖）。
// 将 DeepSeek Harness Desktop 暴露为 10 个面向总指挥编排的原生 pilot_* 工具。

import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { hostApi } from './client.mjs'
import { collectEvidence, prepareEvidence } from './evidence.mjs'
import { resolveNodeExecutable } from './setup.mjs'

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLI_PATH = path.join(ROOT_DIR, 'src', 'cli.mjs')
const VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')).version ?? '1.0.0'
  } catch {
    return '1.0.0'
  }
})()

const SERVER_INFO = { name: 'agy-dsh-pilot', version: VERSION }
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05']
const INSTRUCTIONS = 'Orchestrate DeepSeek Harness Desktop as a first-class execution sub-agent with model probing, high+ reasoning, and automatic quota-failover continuation.'

let clientName = ''

const strProp = (description) => ({ type: 'string', description })
const intProp = (description, def) => ({ type: 'integer', description, ...(def !== undefined ? { default: def } : {}) })

function inferSender(name) {
  const s = String(name ?? '').toLowerCase()
  if (s.includes('antigravity')) return 'antigravity'
  if (s.includes('claude')) return 'claude'
  if (s.includes('codex') || s.includes('chatgpt')) return 'codex'
  return 'pilot'
}

function buildWaitCommand(runId) {
  if (!/^prun-[\w-]+$/.test(String(runId ?? ''))) return undefined
  const nodeBin = resolveNodeExecutable()
  return `"${nodeBin}" "${CLI_PATH}" wait ${runId}`
}

function enrichEndedResult(run) {
  if (!run || typeof run !== 'object') return run
  const terminal = ['completed', 'failed', 'cancelled'].includes(run.state)
  const out = { ...run }
  if (terminal && run.run_id) {
    const ev = collectEvidence(run.run_id)
    if (ev) out.evidence = ev
  }

  if (out.state === 'waiting' || out.needs_user_in_harness) {
    out.hint = 'Harness is waiting for user approval or input in the Desktop window. Notify the user, then wait again.'
    return out
  }
  if (out.failure_kind === 'user_aborted' || out.state === 'cancelled') {
    out.hint = 'Stopped by user or cancelled. Do not retry automatically; report current progress and ask the user.'
    return out
  }
  if (out.state === 'failed' && out.recoverable_by_model_switch) {
    out.hint = `Failed due to ${out.failure_kind}. Call pilot_probe_models to pick a healthy model, then call pilot_dispatch with session_id "${out.session_id}" and the new model to resume in place.`
    return out
  }
  if (out.state === 'completed') {
    const switched = (out.model_switches ?? []).filter((s) => s.status === 'switched')
    const switchNote = switched.length
      ? ` Model auto-switched mid-run (${switched.map((s) => `${s.from ?? '?'} -> ${s.to} [${s.failure_kind}]`).join('; ')}).`
      : ''
    out.hint = `Run completed. Review evidence (changed files & check outputs) and final_text; send targeted fixes to session_id "${out.session_id}" if anything is missing.${switchNote}`
    return out
  }
  if (out.timed_out) {
    out.hint = `Still ${out.state}. Call pilot_wait again with run_id "${out.run_id}" (or wait using wait_command in the background without polling).`
  }
  return out
}

const TOOLS = [
  {
    name: 'pilot_health',
    description: 'Check connectivity, version, PID, and enabled features of the agy-dsh-pilot plugin running inside DeepSeek Harness Desktop. Read-only.',
    annotations: { title: 'Pilot health check', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: {} },
    run: () => hostApi.health(),
  },
  {
    name: 'pilot_list_workspaces',
    description: 'List workspaces currently registered in DeepSeek Harness Desktop sidebar (id, path, title, session_count). Read-only.',
    annotations: { title: 'List Harness workspaces', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: {} },
    run: () => hostApi.listWorkspaces(),
  },
  {
    name: 'pilot_ensure_workspace',
    description: 'Create (optional) and register a local folder as a workspace in DeepSeek Harness Desktop sidebar, returning its workspace id.',
    annotations: { title: 'Ensure Harness workspace', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: strProp('Absolute folder path (~ allowed)'),
        title: strProp('Optional sidebar title (defaults to folder name)'),
        create_dir: { type: 'boolean', description: 'Create folder on disk if missing', default: true },
      },
    },
    run: (args) => hostApi.ensureWorkspace(args),
  },
  {
    name: 'pilot_list_models',
    description: 'List all providers, models, and supported reasoning efforts configured in DeepSeek Harness Desktop along with the current default model. Read-only.',
    annotations: { title: 'List Harness models', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: {} },
    run: () => hostApi.listModels(),
  },
  {
    name: 'pilot_probe_models',
    description: 'Concurrently probe candidate models directly through Harness llm.stream without creating sessions. Measures real availability, failure category (quota/rate/auth/404/network), and first-token latency (TTFT), returning fastest healthy models in recommended order. Read-only.',
    annotations: { title: 'Probe candidate models', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        models: { type: 'array', items: { type: 'string' }, description: 'Candidate provider/model list to probe' },
        providers: { type: 'array', items: { type: 'string' }, description: 'Provider ids to probe when models is omitted' },
        exclude_providers: { type: 'array', items: { type: 'string' }, description: 'Provider ids to skip' },
        concurrency: intProp('Max parallel probes (1-8)', 4),
        timeout_ms: intProp('Per-model probe timeout in ms (2000-45000)', 12000),
        limit: intProp('Max models to probe (1-40)', 12),
      },
    },
    run: (args) => hostApi.probeModels(args),
  },
  {
    name: 'pilot_dispatch',
    description: 'Dispatch a task or follow-up message directly into DeepSeek Harness Desktop (live visible in the Desktop chat window). Supports creating/associating workspaces, selecting a model with reasoning_effort "high+" (auto-aligned to each provider highest tier), configuring fallback_models for seamless mid-run quota/error failover in the same session, steering active runs (mode: "steer"), and running local acceptance checks on completion.',
    annotations: { title: 'Dispatch task to Harness', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['message'],
      properties: {
        message: strProp('Self-contained task specification or follow-up instruction'),
        session_id: strProp('Existing Harness session_id to continue in the same dialog'),
        cwd: strProp('Workspace directory path for a new session (auto-registered in sidebar)'),
        workspace_id: strProp('Existing workspace_id from pilot_list_workspaces'),
        title: strProp('Optional human-readable title for the Harness session'),
        model: strProp('Target provider/model (recommended from pilot_probe_models)'),
        reasoning_effort: strProp('Reasoning effort tier, e.g. "high+" (auto-picks highest tier), "max", "xhigh", "high"'),
        fallback_models: { type: 'array', items: { type: 'string' }, description: 'Backup provider/model list for automatic same-session failover on quota/rate/auth/provider failure (inherits high+ alignment)' },
        mode: { type: 'string', enum: ['followup', 'steer'], default: 'followup', description: 'followup queues after current turn; steer injects into an active turn' },
        team: { type: 'boolean', description: 'Optional: enable or disable Harness Agent Teams for this session' },
        checks: { type: 'array', items: { type: 'string' }, description: 'Local verification commands (e.g. npm test, python -m pytest) executed automatically on completion' },
      },
    },
    run: async (args) => {
      const { checks, ...rest } = args
      const sender = inferSender(clientName)
      const dispatched = await hostApi.dispatch({ ...rest, sender })
      const evidenceCwd = dispatched.cwd ?? rest.cwd
      if (evidenceCwd) {
        prepareEvidence({ runId: dispatched.run_id, cwd: evidenceCwd, checks })
      }
      const waitCmd = buildWaitCommand(dispatched.run_id)
      const isCodex = sender === 'codex'
      return {
        ...dispatched,
        ...(!isCodex && waitCmd ? { wait_command: waitCmd } : {}),
        hint: isCodex
          ? `Dispatched (${dispatched.run_id}). Call pilot_wait with this run_id; avoid polling pilot_status.`
          : `Dispatched (${dispatched.run_id}). Run wait_command in the background and end your turn so your client wakes you automatically on completion with zero polling turns (or call pilot_wait).`,
      }
    },
  },
  {
    name: 'pilot_wait',
    description: 'Wait for a dispatched run to finish (or stop for user approval in Harness) and return its final_text, model_switches audit trail, failure_kind, and workspace evidence (changed files + check results).',
    annotations: { title: 'Wait for Harness run', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['run_id'],
      properties: {
        run_id: strProp('Run id returned by pilot_dispatch'),
        timeout_s: intProp('Max wait duration in seconds (Antigravity capped at 170s per call)', 160),
      },
    },
    run: async ({ run_id, timeout_s }) => {
      const sender = inferSender(clientName)
      const cap = sender === 'antigravity' ? 170 : sender === 'codex' ? 3500 : 160
      const effectiveSec = Math.min(Math.max(Number(timeout_s) || cap, 1), cap)
      const res = await hostApi.wait({ run_id, timeout_s: effectiveSec })
      return enrichEndedResult(res)
    },
  },
  {
    name: 'pilot_status',
    description: 'Inspect current state, active model, model_switches audit trail, failure_kind, and recent events of a dispatched run without blocking. Read-only.',
    annotations: { title: 'Inspect run status', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['run_id'],
      properties: {
        run_id: strProp('Run id returned by pilot_dispatch'),
        tail: intProp('Number of recent events to include', 10),
      },
    },
    run: async (args) => enrichEndedResult(await hostApi.status(args)),
  },
  {
    name: 'pilot_read_session',
    description: 'Read the most recent messages and called tool names of a Harness session to review context before sending follow-up instructions. Read-only.',
    annotations: { title: 'Read Harness session', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['session_id'],
      properties: {
        session_id: strProp('Harness session_id'),
        last: intProp('Number of recent messages to return', 12),
      },
    },
    run: (args) => hostApi.readSession(args),
  },
  {
    name: 'pilot_cancel',
    description: 'Stop an active run or Harness session immediately and clear any pending fallback_models queue so it will not auto-resume.',
    annotations: { title: 'Cancel Harness run', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        run_id: strProp('Run id to stop'),
        session_id: strProp('Session id to stop when run_id is omitted'),
      },
    },
    run: (args) => hostApi.cancel(args),
  },
]

function writeRpc(message) {
  process.stdout.write(JSON.stringify(message) + '\n')
}

async function handleRequest(req) {
  switch (req.method) {
    case 'initialize': {
      clientName = req.params?.clientInfo?.name ?? ''
      const asked = req.params?.protocolVersion
      return {
        protocolVersion: SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[0],
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      }
    }
    case 'ping':
      return {}
    case 'tools/list':
      return {
        tools: TOOLS.map(({ run: _run, ...meta }) => meta),
      }
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === req.params?.name)
      if (!tool) {
        throw Object.assign(new Error(`Unknown tool: ${req.params?.name}`), { code: -32602 })
      }
      try {
        const result = await tool.run(req.params?.arguments ?? {})
        return { content: [{ type: 'text', text: JSON.stringify(result) }] }
      } catch (err) {
        return { content: [{ type: 'text', text: String(err?.message ?? err) }], isError: true }
      }
    }
    default:
      throw Object.assign(new Error(`Method not found: ${req.method}`), { code: -32601 })
  }
}

const rl = readline.createInterface({ input: process.stdin })
let inFlight = 0
let stdinClosed = false

function exitWhenDrained() {
  if (stdinClosed && inFlight === 0) {
    process.stdout.write('', () => process.exit(0))
  }
}

rl.on('close', () => {
  stdinClosed = true
  exitWhenDrained()
})

const initialPpid = process.ppid
setInterval(() => {
  if (process.ppid !== initialPpid) process.exit(0)
  if (process.platform === 'win32') {
    try {
      process.kill(initialPpid, 0)
    } catch (err) {
      if (err?.code !== 'EPERM') process.exit(0)
    }
  }
}, 5000).unref()

rl.on('line', async (line) => {
  if (!line.trim()) return
  let req
  try {
    req = JSON.parse(line)
  } catch {
    return writeRpc({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
  }
  if (!req || typeof req !== 'object' || Array.isArray(req) || typeof req.method !== 'string') {
    return writeRpc({ jsonrpc: '2.0', id: req?.id ?? null, error: { code: -32600, message: 'Invalid Request' } })
  }
  if (req.id === undefined) return // 通知类消息无需响应

  inFlight += 1
  try {
    const result = await handleRequest(req)
    writeRpc({ jsonrpc: '2.0', id: req.id, result })
  } catch (err) {
    writeRpc({ jsonrpc: '2.0', id: req.id, error: { code: err?.code || -32603, message: String(err?.message ?? err) } })
  } finally {
    inFlight -= 1
    exitWhenDrained()
  }
})
