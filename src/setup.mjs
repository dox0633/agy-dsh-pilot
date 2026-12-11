// 跨平台一键 MCP 客户端注册与卸载器：
// 自动探测客户机已安装的 Antigravity、Claude Code 与 Codex，幂等写入/移除 agy-dsh-pilot 条目，
// 写前自动生成 .bak 备份，绝不触碰用户原有其他 MCP 服务器配置。

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const MCP_KEY = 'agy-dsh-pilot'
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SERVER_ENTRY = path.join(ROOT_DIR, 'src', 'mcp-server.mjs')

export function resolveNodeExecutable() {
  // 若当前本身就是标准 Node 进程（非 Electron），直接使用当前绝对路径最可靠
  if (!process.versions.electron && process.execPath && fs.existsSync(process.execPath)) {
    return process.execPath
  }
  const cmd = process.platform === 'win32' ? 'where' : 'which'
  const probe = spawnSync(cmd, ['node'], { encoding: 'utf8' })
  if (probe.status === 0 && probe.stdout) {
    const first = probe.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean)
    if (first && fs.existsSync(first)) return first
  }
  return process.execPath
}

function backupOnce(filePath) {
  if (!fs.existsSync(filePath)) return
  const bak = `${filePath}.bak-${MCP_KEY}`
  if (!fs.existsSync(bak)) {
    try { fs.copyFileSync(filePath, bak) } catch { /* 忽略备份异常 */ }
  }
}

function writeAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.tmp`
  fs.writeFileSync(tmp, content, 'utf8')
  fs.renameSync(tmp, filePath)
}

function updateJsonMcpConfig(filePath, { nodePath, serverEntry, remove, createIfMissing }) {
  const exists = fs.existsSync(filePath)
  const parentExists = fs.existsSync(path.dirname(filePath))
  if (!exists && (remove || (!createIfMissing && !parentExists))) {
    return { file: filePath, status: 'skipped_not_found' }
  }
  let data = {}
  if (exists) {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').trim()
    if (raw) {
      data = JSON.parse(raw)
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error(`Invalid JSON root object in ${filePath}`)
      }
    }
  }
  if (!data.mcpServers || typeof data.mcpServers !== 'object') {
    if (remove) return { file: filePath, status: 'not_registered' }
    data.mcpServers = {}
  }

  if (remove) {
    if (!Object.hasOwn(data.mcpServers, MCP_KEY)) {
      return { file: filePath, status: 'not_registered' }
    }
    backupOnce(filePath)
    delete data.mcpServers[MCP_KEY]
    writeAtomic(filePath, JSON.stringify(data, null, 2) + '\n')
    return { file: filePath, status: 'removed' }
  }

  backupOnce(filePath)
  data.mcpServers[MCP_KEY] = {
    command: nodePath,
    args: [serverEntry],
  }
  writeAtomic(filePath, JSON.stringify(data, null, 2) + '\n')
  return { file: filePath, status: 'registered' }
}

function tomlString(v) {
  return JSON.stringify(String(v))
}

function updateCodexToml(filePath, { nodePath, serverEntry, remove }) {
  const exists = fs.existsSync(filePath)
  const parentExists = fs.existsSync(path.dirname(filePath))
  if (!exists && (remove || !parentExists)) {
    return { file: filePath, status: 'skipped_not_found' }
  }
  const eol = exists && fs.readFileSync(filePath, 'utf8').includes('\r\n') ? '\r\n' : '\n'
  const raw = exists ? fs.readFileSync(filePath, 'utf8') : ''
  const sectionHeaderRe = /^\[mcp_servers\.(?:"agy-dsh-pilot"|agy-dsh-pilot)\]\s*$/
  const lines = raw ? raw.split(/\r?\n/) : []

  // 移除既有 agy-dsh-pilot 配置块，保留其他所有表项不动
  const cleaned = []
  let skipping = false
  let foundExisting = false
  for (const line of lines) {
    if (sectionHeaderRe.test(line.trim())) {
      skipping = true
      foundExisting = true
      continue
    }
    if (skipping && /^\[/.test(line.trim())) {
      skipping = false
    }
    if (!skipping) cleaned.push(line)
  }

  if (remove) {
    if (!foundExisting) return { file: filePath, status: 'not_registered' }
    backupOnce(filePath)
    const out = cleaned.join(eol).replace(/(\r?\n){3,}/g, `${eol}${eol}`).trimEnd() + eol
    writeAtomic(filePath, out)
    return { file: filePath, status: 'removed' }
  }

  backupOnce(filePath)
  const block = [
    `[mcp_servers.${MCP_KEY}]`,
    `command = ${tomlString(nodePath)}`,
    `args = [${tomlString(serverEntry)}]`,
    `tool_timeout_sec = 3600`,
  ]
  const base = cleaned.join(eol).trimEnd()
  const out = (base ? `${base}${eol}${eol}` : '') + block.join(eol) + eol
  writeAtomic(filePath, out)
  return { file: filePath, status: 'registered' }
}

/**
 * 自动向本机已安装的 Antigravity / Claude Code / Codex 注册或卸载 agy-dsh-pilot MCP。
 */
export function installMcpConfigs({
  remove = false,
  homeDir = os.homedir(),
  nodePath = resolveNodeExecutable(),
  serverEntry = SERVER_ENTRY,
  forceAntigravity = false,
} = {}) {
  const targets = [
    {
      client: 'Antigravity',
      fn: () => updateJsonMcpConfig(
        path.join(homeDir, '.gemini', 'config', 'mcp_config.json'),
        { nodePath, serverEntry, remove, createIfMissing: forceAntigravity || fs.existsSync(path.join(homeDir, '.gemini')) },
      ),
    },
    {
      client: 'Claude Code',
      fn: () => updateJsonMcpConfig(
        path.join(homeDir, '.claude.json'),
        { nodePath, serverEntry, remove, createIfMissing: false },
      ),
    },
    {
      client: 'Codex',
      fn: () => updateCodexToml(
        path.join(homeDir, '.codex', 'config.toml'),
        { nodePath, serverEntry, remove },
      ),
    },
  ]

  const results = targets.map(({ client, fn }) => {
    try {
      return { client, ...fn() }
    } catch (err) {
      return { client, status: 'error', error: String(err?.message ?? err) }
    }
  })

  const changed = results.filter((r) => r.status === 'registered' || r.status === 'removed')
  const summary = changed.length
    ? changed.map((r) => `${r.client}: ${r.status}`).join(', ')
    : (remove ? 'no existing entries found' : 'no supported AI client config directory found')

  return {
    action: remove ? 'remove' : 'install',
    server_entry: serverEntry,
    node_path: nodePath,
    results,
    summary,
  }
}
