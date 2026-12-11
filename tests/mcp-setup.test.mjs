import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { apply } from '../plugin/lib/index.js'
import { installMcpConfigs } from '../src/setup.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MCP_SERVER = path.join(ROOT, 'src', 'mcp-server.mjs')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test('setup registers and removes Antigravity, Claude Code, and Codex cleanly while preserving existing entries', (t) => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pilot-home-'))
  t.after(() => fs.rmSync(fakeHome, { recursive: true, force: true }))

  const agyConfig = path.join(fakeHome, '.gemini', 'config', 'mcp_config.json')
  const claudeConfig = path.join(fakeHome, '.claude.json')
  const codexConfig = path.join(fakeHome, '.codex', 'config.toml')

  fs.mkdirSync(path.dirname(agyConfig), { recursive: true })
  fs.mkdirSync(path.dirname(codexConfig), { recursive: true })
  fs.writeFileSync(agyConfig, JSON.stringify({ mcpServers: { existing: { url: 'http://127.0.0.1:9999/mcp' } } }, null, 2))
  fs.writeFileSync(claudeConfig, JSON.stringify({ theme: 'dark', mcpServers: { keepme: { command: 'echo' } } }, null, 2))
  fs.writeFileSync(codexConfig, 'model = "demo"\r\n\r\n[mcp_servers.other]\r\ncommand = "echo"\r\n')

  const installed = installMcpConfigs({
    homeDir: fakeHome,
    nodePath: '/usr/local/bin/node',
    serverEntry: '/opt/agy-dsh-pilot/src/mcp-server.mjs',
  })
  assert.equal(installed.results.every((r) => r.status === 'registered'), true)

  const agyAfter = JSON.parse(fs.readFileSync(agyConfig, 'utf8'))
  assert.ok(agyAfter.mcpServers.existing)
  assert.deepEqual(agyAfter.mcpServers['agy-dsh-pilot'], {
    command: '/usr/local/bin/node',
    args: ['/opt/agy-dsh-pilot/src/mcp-server.mjs'],
  })

  const codexAfter = fs.readFileSync(codexConfig, 'utf8')
  assert.match(codexAfter, /\[mcp_servers\.other\]/)
  assert.match(codexAfter, /\[mcp_servers\.agy-dsh-pilot\]/)
  assert.match(codexAfter, /tool_timeout_sec = 3600/)
  assert.ok(codexAfter.includes('\r\n'), 'preserves CRLF line endings')

  // 备份文件已自动生成
  assert.ok(fs.existsSync(`${agyConfig}.bak-agy-dsh-pilot`))

  // 一键卸载保留用户原有其他配置
  const removed = installMcpConfigs({ homeDir: fakeHome, remove: true })
  assert.equal(removed.results.every((r) => r.status === 'removed'), true)
  const agyClean = JSON.parse(fs.readFileSync(agyConfig, 'utf8'))
  assert.ok(agyClean.mcpServers.existing)
  assert.equal(agyClean.mcpServers['agy-dsh-pilot'], undefined)
  const codexClean = fs.readFileSync(codexConfig, 'utf8')
  assert.match(codexClean, /\[mcp_servers\.other\]/)
  assert.doesNotMatch(codexClean, /agy-dsh-pilot/)
})

test('MCP server exposes 10 pilot_* tools over JSON-RPC stdio and executes pilot_health against live host', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pilot-mcp-'))
  const pilotHome = path.join(tmpDir, 'pilot-home')
  process.env.AGY_DSH_PILOT_HOME = pilotHome
  process.env.AGY_DSH_PILOT_AUTO_SETUP = '0'
  process.env.AGY_DSH_PILOT_PORT = '0'

  const disposers = []
  apply({
    on: () => () => {},
    effect: (fn) => { const c = fn(); if (c) disposers.push(c) },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    workspaceRegistry: { list: () => [] },
    sessionController: { modelCatalog: async () => ({ default: null, groups: [] }) },
  })
  t.after(() => {
    disposers.forEach((fn) => { try { fn() } catch { /* ignore */ } })
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  for (let i = 0; i < 40 && !fs.existsSync(path.join(pilotHome, 'runtime.json')); i++) await sleep(25)

  const replies = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MCP_SERVER], {
      env: { ...process.env, AGY_DSH_PILOT_HOME: pilotHome },
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.on('error', reject)
    child.on('close', () => {
      if (err) return reject(new Error(err))
      const parsed = out.trim().split('\n').map((l) => JSON.parse(l))
      resolve(Object.fromEntries(parsed.map((m) => [m.id, m])))
    })
    child.stdin.end([
      { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'antigravity-client' } } },
      { id: 2, method: 'tools/list' },
      { id: 3, method: 'tools/call', params: { name: 'pilot_health', arguments: {} } },
    ].map((m) => JSON.stringify({ jsonrpc: '2.0', ...m })).join('\n') + '\n')
  })

  assert.equal(replies[1].result.serverInfo.name, 'agy-dsh-pilot')
  const toolNames = replies[2].result.tools.map((x) => x.name)
  assert.equal(toolNames.length, 10)
  for (const expected of ['pilot_health', 'pilot_list_workspaces', 'pilot_ensure_workspace', 'pilot_list_models', 'pilot_probe_models', 'pilot_dispatch', 'pilot_wait', 'pilot_status', 'pilot_read_session', 'pilot_cancel']) {
    assert.ok(toolNames.includes(expected), expected)
  }

  const healthData = JSON.parse(replies[3].result.content[0].text)
  assert.equal(healthData.ok, true)
  assert.equal(healthData.name, 'agy-dsh-pilot')
})
