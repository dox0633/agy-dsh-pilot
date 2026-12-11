// 本机回环 HTTP + Bearer Token 客户端：读取 ~/.agy-dsh-pilot/runtime.json 并与 DSH 插件通信。

import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

export function getPilotHome() {
  if (process.env.AGY_DSH_PILOT_HOME?.trim()) {
    return path.resolve(process.env.AGY_DSH_PILOT_HOME.trim())
  }
  return path.join(os.homedir(), '.agy-dsh-pilot')
}

export function readRuntimeInfo() {
  const file = path.join(getPilotHome(), 'runtime.json')
  if (!fs.existsSync(file)) {
    throw new Error('DeepSeek Harness Desktop is not running or the "agy-dsh-pilot" plugin is not enabled (runtime.json not found).')
  }
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    throw new Error(`Invalid runtime metadata at ${file}. Restart DeepSeek Harness Desktop to refresh it.`)
  }
  if (!parsed?.host || !parsed?.port || !parsed?.token) {
    throw new Error('Incomplete runtime metadata. Restart DeepSeek Harness Desktop and ensure agy-dsh-pilot is enabled.')
  }
  return parsed
}

export function requestHost(method, pathname, body = undefined, { timeoutMs = 30000 } = {}) {
  const rt = readRuntimeInfo()
  return new Promise((resolve, reject) => {
    const payload = method === 'POST' ? JSON.stringify(body ?? {}) : null
    const req = http.request(
      {
        hostname: rt.host,
        port: rt.port,
        path: pathname,
        method,
        headers: {
          authorization: `Bearer ${rt.token}`,
          ...(payload != null ? { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) } : {}),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          let parsed
          try {
            parsed = JSON.parse(raw)
          } catch {
            return reject(new Error(`Unexpected non-JSON reply from agy-dsh-pilot host (HTTP ${res.statusCode}).`))
          }
          if (res.statusCode >= 400 || parsed?.ok === false) {
            return reject(new Error(parsed?.error || `Host request failed (HTTP ${res.statusCode}).`))
          }
          resolve(parsed.data)
        })
      },
    )

    req.on('timeout', () => {
      req.destroy(new Error(`Host request ${method} ${pathname} timed out after ${timeoutMs}ms.`))
    })
    req.on('error', (err) => {
      if (err?.code === 'ECONNREFUSED') {
        return reject(new Error('Cannot reach agy-dsh-pilot inside DeepSeek Harness Desktop (connection refused). Make sure Harness Desktop is open and the plugin is enabled.'))
      }
      reject(err)
    })

    if (payload != null) req.write(payload)
    req.end()
  })
}

export const hostApi = {
  health: () => requestHost('GET', '/health', undefined, { timeoutMs: 5000 }),
  listWorkspaces: () => requestHost('GET', '/workspaces'),
  ensureWorkspace: (params) => requestHost('POST', '/workspaces/ensure', params),
  listModels: () => requestHost('GET', '/models'),
  probeModels: (params = {}) => {
    const perModel = Number(params.timeout_ms) || 12000
    const timeoutMs = Math.min(Math.max(perModel * 4, 45000), 180000)
    return requestHost('POST', '/models/probe', params, { timeoutMs })
  },
  dispatch: (params) => requestHost('POST', '/dispatch', params, { timeoutMs: 30000 }),
  status: (params) => requestHost('POST', '/runs/status', params),
  wait: (params) => {
    const sec = Math.min(Math.max(Number(params?.timeout_s) || 120, 1), 3600)
    return requestHost('POST', '/runs/wait', params, { timeoutMs: (sec + 15) * 1000 })
  },
  cancel: (params) => requestHost('POST', '/runs/cancel', params, { timeoutMs: 30000 }),
  readSession: (params) => requestHost('POST', '/sessions/read', params),
}
