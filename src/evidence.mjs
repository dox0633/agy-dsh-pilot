// 轻量级工作区证据链采集器：
// 1. 派单前拍摄工作区目录轻量快照（忽略 .git / node_modules / 缓存目录）
// 2. 完工后自动对比得出 created / modified / deleted 清单
// 3. 按顺序在工作区执行 checks 验收命令，仅截取尾部精简日志以保护主代理上下文额度

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { getPilotHome } from './client.mjs'

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  '.pytest_cache',
  '.mypy_cache',
  'dist',
  'build',
  '.next',
])

const MAX_SCAN_FILES = 6000
const MAX_OUTPUT_LINES = 35
const DEFAULT_CHECK_TIMEOUT_MS = 120_000

function scanDirectory(rootDir) {
  const entries = {}
  let count = 0
  let truncated = false

  function walk(currentDir, relPrefix) {
    if (truncated) return
    let items
    try {
      items = fs.readdirSync(currentDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const dirent of items) {
      if (truncated) return
      if (dirent.isDirectory()) {
        if (IGNORED_DIRS.has(dirent.name)) continue
        walk(path.join(currentDir, dirent.name), relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name)
        continue
      }
      if (!dirent.isFile()) continue
      count += 1
      if (count > MAX_SCAN_FILES) {
        truncated = true
        return
      }
      const fullPath = path.join(currentDir, dirent.name)
      const relPath = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name
      try {
        const st = fs.statSync(fullPath)
        entries[relPath] = { size: st.size, mtimeMs: Math.round(st.mtimeMs) }
      } catch { /* 跳过并发消失的临时文件 */ }
    }
  }

  walk(rootDir, '')
  return { entries, truncated }
}

function evidenceFilePath(runId) {
  return path.join(getPilotHome(), 'evidence', `${runId}.json`)
}

export function prepareEvidence({ runId, cwd, checks }) {
  if (!runId || !cwd || !fs.existsSync(cwd)) return null
  const snap = scanDirectory(cwd)
  const record = {
    run_id: runId,
    cwd,
    checks: Array.isArray(checks) ? checks.filter((c) => typeof c === 'string' && c.trim()) : [],
    before: snap.entries,
    truncated: snap.truncated,
    collected: null,
  }
  const file = evidenceFilePath(runId)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(record), { mode: 0o600 })
  return record
}

function runCheckCommand(command, cwd, timeoutMs = DEFAULT_CHECK_TIMEOUT_MS) {
  const started = Date.now()
  const res = spawnSync(command, {
    cwd,
    shell: true,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  })
  const merged = [res.stdout, res.stderr].filter(Boolean).join('\n').trim()
  const lines = merged ? merged.split(/\r?\n/) : []
  const tail = lines.slice(-MAX_OUTPUT_LINES).join('\n')
  return {
    command,
    passed: res.status === 0 && !res.error,
    exit_code: res.status ?? null,
    duration_ms: Date.now() - started,
    ...(res.error ? { error: res.error.message } : {}),
    ...(tail ? { output_tail: tail } : {}),
  }
}

export function collectEvidence(runId) {
  if (!runId) return null
  const file = evidenceFilePath(runId)
  if (!fs.existsSync(file)) return null

  let record
  try {
    record = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
  if (record.collected) return record.collected
  if (!record.cwd || !fs.existsSync(record.cwd)) return null

  const after = scanDirectory(record.cwd)
  const beforeMap = record.before ?? {}
  const afterMap = after.entries

  const created = []
  const modified = []
  const deleted = []

  for (const [rel, meta] of Object.entries(afterMap)) {
    const prev = beforeMap[rel]
    if (!prev) created.push(rel)
    else if (prev.size !== meta.size || prev.mtimeMs !== meta.mtimeMs) modified.push(rel)
  }
  for (const rel of Object.keys(beforeMap)) {
    if (!Object.hasOwn(afterMap, rel)) deleted.push(rel)
  }

  const checkResults = (record.checks ?? []).map((cmd) => runCheckCommand(cmd, record.cwd))
  const collected = {
    source: 'agy-dsh-pilot',
    cwd: record.cwd,
    changes: {
      created: created.sort(),
      modified: modified.sort(),
      deleted: deleted.sort(),
      ...(record.truncated || after.truncated ? { truncated: true } : {}),
    },
    ...(checkResults.length ? { checks: checkResults, all_checks_passed: checkResults.every((c) => c.passed) } : {}),
  }

  record.collected = collected
  try {
    fs.writeFileSync(file, JSON.stringify(record), { mode: 0o600 })
  } catch { /* 忽略写回缓存失败 */ }
  return collected
}
