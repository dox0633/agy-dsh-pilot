#!/usr/bin/env node
// agy-dsh-pilot 命令行入口：支持一键 setup/remove、健康诊断、模型探活、派单与零轮询后台 wait。

import { hostApi } from './client.mjs'
import { collectEvidence, prepareEvidence } from './evidence.mjs'
import { installMcpConfigs } from './setup.mjs'

const USAGE = `Usage: agy-dsh-pilot <command> [options]

Commands:
  setup [--remove] [--force-antigravity]          Register (or remove) MCP config for Antigravity, Claude Code & Codex
  health                                          Verify connectivity with DeepSeek Harness Desktop plugin
  workspaces                                      List registered Harness workspaces
  ensure-workspace <dir> [--title <name>]         Create and register a workspace in Harness sidebar
  models                                          List all models and reasoning efforts in Harness
  probe [--models p/m,p2/m2] [--providers p1,p2] [--limit 12] [--timeout 12000]
                                                  Concurrently probe candidate models and rank by latency
  dispatch [--cwd <dir> | --workspace <id> | --session <id>] [--model <p/m>] [--effort high+]
           [--fallback p1/m1,p2/m2] [--title <t>] [--mode followup|steer] [--check <cmd>] <message...>
                                                  Dispatch a task into DeepSeek Harness Desktop
  wait <run_id> [--timeout <seconds>]             Block until run completes or needs user input (zero-polling waiter)
  status <run_id>                                 Inspect run status without blocking
  read <session_id> [--last 12]                   Read recent messages of a session
  cancel <run_id> | --session <session_id>        Cancel a run or session`

function parseArgs(argv) {
  const flags = {}
  const checks = []
  const positional = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--remove' || arg === '--force-antigravity') {
      flags[arg.slice(2)] = true
    } else if (arg === '--check') {
      if (argv[i + 1]) checks.push(argv[++i])
    } else if (arg.startsWith('--')) {
      flags[arg.slice(2)] = argv[++i]
    } else {
      positional.push(arg)
    }
  }
  return { flags, checks, positional }
}

const printJson = (obj) => console.log(JSON.stringify(obj, null, 2))
const splitCsv = (val) => (val ? String(val).split(',').map((s) => s.trim()).filter(Boolean) : undefined)

async function waitLoop(runId, totalSec) {
  const deadline = Date.now() + totalSec * 1000
  let latest = null
  while (Date.now() < deadline) {
    const remaining = Math.max(1, Math.ceil((deadline - Date.now()) / 1000))
    const chunkSec = Math.min(remaining, 300)
    latest = await hostApi.wait({ run_id: runId, timeout_s: chunkSec })
    if (!latest.timed_out || latest.needs_user_in_harness) break
  }
  if (latest && ['completed', 'failed', 'cancelled'].includes(latest.state)) {
    const ev = collectEvidence(runId)
    if (ev) latest.evidence = ev
  }
  printJson(latest)
  process.exitCode = latest?.state === 'completed' || latest?.state === 'waiting' ? 0 : 1
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2)
  const { flags, checks, positional } = parseArgs(rest)

  switch (cmd) {
    case 'setup': {
      const report = installMcpConfigs({
        remove: Boolean(flags.remove),
        forceAntigravity: Boolean(flags['force-antigravity']),
      })
      printJson(report)
      return
    }
    case 'health':
      return printJson(await hostApi.health())
    case 'workspaces':
      return printJson(await hostApi.listWorkspaces())
    case 'ensure-workspace':
      return printJson(await hostApi.ensureWorkspace({ path: positional[0], title: flags.title }))
    case 'models':
      return printJson(await hostApi.listModels())
    case 'probe':
      return printJson(await hostApi.probeModels({
        ...(splitCsv(flags.models) ? { models: splitCsv(flags.models) } : {}),
        ...(splitCsv(flags.providers) ? { providers: splitCsv(flags.providers) } : {}),
        ...(splitCsv(flags.exclude) ? { exclude_providers: splitCsv(flags.exclude) } : {}),
        ...(flags.limit ? { limit: Number(flags.limit) } : {}),
        ...(flags.timeout ? { timeout_ms: Number(flags.timeout) } : {}),
        ...(flags.concurrency ? { concurrency: Number(flags.concurrency) } : {}),
      }))
    case 'dispatch': {
      const message = positional.join(' ').trim()
      if (!message) throw new Error('Message is required for dispatch.')
      const res = await hostApi.dispatch({
        message,
        cwd: flags.cwd,
        workspace_id: flags.workspace,
        session_id: flags.session,
        title: flags.title,
        model: flags.model,
        reasoning_effort: flags.effort,
        fallback_models: splitCsv(flags.fallback),
        mode: flags.mode || 'followup',
        sender: flags.from || 'cli',
      })
      if (res.cwd || flags.cwd) {
        prepareEvidence({ runId: res.run_id, cwd: res.cwd || flags.cwd, checks })
      }
      return printJson(res)
    }
    case 'wait': {
      if (!positional[0]) throw new Error('run_id is required.')
      const totalSec = Number(flags.timeout) || 24 * 3600
      return waitLoop(positional[0], totalSec)
    }
    case 'status':
      return printJson(await hostApi.status({ run_id: positional[0], tail: Number(flags.tail) || 15 }))
    case 'read':
      return printJson(await hostApi.readSession({ session_id: positional[0], last: Number(flags.last) || 12 }))
    case 'cancel':
      return printJson(await hostApi.cancel(flags.session ? { session_id: flags.session } : { run_id: positional[0] }))
    default:
      console.error(USAGE)
      process.exitCode = cmd ? 2 : 0
  }
}

main().catch((err) => {
  console.error(`[agy-dsh-pilot] ${err?.message ?? err}`)
  process.exitCode = 1
})
