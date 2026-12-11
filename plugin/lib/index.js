// agy-dsh-pilot DSH Desktop 宿主插件入口（Cordis 插件）。
// 仅监听本机回环 127.0.0.1（随机空闲端口 + 256-bit 随机 Bearer Token），
// 绝不暴露局域网/公网，退出时自动清理运行时状态文件。

import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPilotRunner, pilotDataDir } from './runner.js'

export const name = 'agy-dsh-pilot'
export const inject = ['sessionController', 'workspaceRegistry']

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')).version ?? '1.0.0'
  } catch {
    return '1.0.0'
  }
})()

const MAX_BODY_BYTES = 2 * 1024 * 1024

function runtimeFilePath() {
  return path.join(pilotDataDir(), 'runtime.json')
}

function writeRuntimeFile(info) {
  const dir = pilotDataDir()
  fs.mkdirSync(dir, { recursive: true })
  const file = runtimeFilePath()
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(info, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

function removeOwnRuntimeFile(expectedToken) {
  try {
    const file = runtimeFilePath()
    if (!fs.existsSync(file)) return
    const cur = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (cur?.token === expectedToken) fs.rmSync(file, { force: true })
  } catch { /* 忽略清理错误 */ }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request payload exceeds 2MB limit.'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new Error('Invalid JSON request body.'))
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(payload))
}

function verifyBearer(req, expectedToken) {
  const header = String(req.headers.authorization ?? '')
  if (!header.startsWith('Bearer ')) return false
  const got = Buffer.from(header.slice(7))
  const want = Buffer.from(expectedToken)
  return got.length === want.length && crypto.timingSafeEqual(got, want)
}

export function apply(ctx) {
  const services = {
    llm: null,
    agentDefaultModel: null,
    accountController: null,
    agentTeams: null,
    agents: null,
  }

  // 按需可选注入宿主服务（缺失时不阻断核心功能）
  if (typeof ctx.inject === 'function') {
    for (const key of Object.keys(services)) {
      ctx.inject([key], (child) => {
        services[key] = child[key]
        child.effect?.(() => () => {
          if (services[key] === child[key]) services[key] = null
        }, `agy-dsh-pilot-${key}`)
      })
    }
  }

  const getServices = () => ({
    llm: services.llm ?? (() => { try { return ctx.llm ?? null } catch { return null } })(),
    agentDefaultModel: services.agentDefaultModel ?? (() => { try { return ctx.agentDefaultModel ?? null } catch { return null } })(),
    accountController: services.accountController ?? (() => { try { return ctx.accountController ?? null } catch { return null } })(),
    agentTeams: services.agentTeams ?? (() => { try { return ctx.agentTeams ?? null } catch { return null } })(),
    agents: services.agents ?? (() => { try { return ctx.agents ?? null } catch { return null } })(),
  })

  const runner = createPilotRunner({
    ctx,
    controller: ctx.sessionController,
    registry: ctx.workspaceRegistry,
    getServices,
    logger: ctx.logger,
  })

  const token = crypto.randomBytes(32).toString('hex')
  const preferredPort = Number(process.env.AGY_DSH_PILOT_PORT) || 0

  const routes = {
    'GET /health': async () => ({
      ok: true,
      name,
      version: VERSION,
      pid: process.pid,
      features: ['probe_models', 'high_plus_effort', 'model_failover', 'steer'],
    }),
    'GET /workspaces': () => runner.listWorkspaces(),
    'POST /workspaces/ensure': (body) => runner.ensureWorkspace(body),
    'GET /models': () => runner.listModels(),
    'POST /models/probe': (body) => runner.probeModels(body),
    'POST /dispatch': (body) => runner.dispatch(body),
    'POST /runs/status': (body) => runner.getRunStatus(body),
    'POST /runs/wait': (body) => runner.waitRun(body),
    'POST /runs/cancel': (body) => runner.cancelRun(body),
    'POST /sessions/read': (body) => runner.readSession(body),
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!verifyBearer(req, token)) {
        return sendJson(res, 401, { error: 'Unauthorized: invalid or missing Bearer token.' })
      }
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      const routeKey = `${req.method} ${pathname}`
      const handler = routes[routeKey]
      if (!handler) {
        return sendJson(res, 404, { error: `Unknown endpoint: ${routeKey}` })
      }
      const body = req.method === 'POST' ? await readJsonBody(req) : {}
      const data = await handler(body)
      sendJson(res, 200, { ok: true, data })
    } catch (err) {
      sendJson(res, 400, { ok: false, error: String(err?.message ?? err) })
    }
  })

  // 可选：启用插件时自动向已安装的本机 AI 客户端注册 MCP（可用环境变量关闭）
  if (process.env.AGY_DSH_PILOT_AUTO_SETUP !== '0') {
    import('../../src/setup.mjs')
      .then((mod) => mod.installMcpConfigs({ silent: true }))
      .then((report) => {
        ctx.logger?.info?.(`[agy-dsh-pilot] auto-setup: ${report.summary}`)
      })
      .catch((err) => {
        ctx.logger?.warn?.(`[agy-dsh-pilot] auto-setup skipped: ${err?.message ?? err}`)
      })
  }

  ctx.effect(() => {
    server.listen(preferredPort, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : preferredPort
      writeRuntimeFile({
        name,
        version: VERSION,
        pid: process.pid,
        host: '127.0.0.1',
        port,
        token,
        started_at: new Date().toISOString(),
      })
      ctx.logger?.info?.(`[agy-dsh-pilot] listening on http://127.0.0.1:${port}`)
    })
    server.on('error', (err) => {
      ctx.logger?.error?.(`[agy-dsh-pilot] server error: ${err?.message ?? err}`)
    })

    return () => {
      runner.dispose()
      removeOwnRuntimeFile(token)
      try { server.close() } catch { /* 忽略 */ }
    }
  }, 'agy-dsh-pilot-server')
}
