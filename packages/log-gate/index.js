import { homedir } from 'node:os'
import { join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { decideBlock } from './src/match.js'
import { destinationClause, inspectDestination, requestHostDecision } from './src/official-host.js'
import { authorize, ensureRouteToken, tokenBootstrapAllowed, TOKEN_HEADER } from './src/route-guard.js'

export const name = 'log-gate'
export const inject = ['sessionLogDeepSeek', 'sessions']

export const Config = Schema.object({
  mode: Schema.union(['all', 'listed']).default('all').volatile(),
  rules: Schema.array(Schema.string()).default([]).volatile(),
})

function read(value, fallback) {
  if (value && typeof value === 'object' && typeof value.get === 'function') {
    const got = value.get()
    return got === undefined || got === null ? fallback : got
  }
  return value === undefined || value === null ? fallback : value
}

export function currentRules(config = {}) {
  return {
    mode: read(config.mode, 'all') === 'listed' ? 'listed' : 'all',
    rules: [...read(config.rules, [])],
  }
}

export function uploadDecision({ mode, rules, cwd, destination, request }) {
  const direct = requestHostDecision(request)
  if (direct === 'block') return { blocked: true, reason: 'non-official-host' }
  if (direct === 'allow') return decideBlock({ mode, rules, cwd })
  if (destination?.action === 'block') return { blocked: true, reason: 'non-official-host' }
  return decideBlock({ mode, rules, cwd })
}

export function classifyLive(sessions, config, destination) {
  const rules = currentRules(config)
  return [...sessions].map((session) => {
    const cwd = session?.header?.cwd || null
    const decision = uploadDecision({ ...rules, cwd, destination })
    return {
      id: session?.id || null,
      cwd,
      blocked: decision.blocked,
      reason: decision.reason,
    }
  })
}

export function statusMessage(rows, config, destination) {
  const rules = currentRules(config)
  const blocked = rows.filter((row) => row.blocked).length
  const open = rows.length - blocked
  const base = rules.mode === 'all'
    ? `dsh-log-gate: session-log upload is blocked for every live session (${blocked} blocked, ${open} still eligible). Telemetry is a separate switch. / 日志闸门：当前实时会话的官方会话日志上传都已拦住（拦住 ${blocked}，仍会上传 ${open}）。遥测是另一个开关。`
    : `dsh-log-gate: listed rules, ${blocked} live session(s) blocked, ${open} still eligible. Unknown cwd is not blocked. / 日志闸门：按列出的规则，拦住 ${blocked} 个实时会话，${open} 个仍会上传。读不到 cwd 时不拦。`
  return destination ? `${base} ${destinationClause(destination)}` : base
}

function log(ctx, message) {
  if (typeof ctx?.logger?.info === 'function') ctx.logger.info(message)
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/**
 * Register on connection.fetch. dsh 0.2.2-rc.4 admits that route inside the
 * shared /api handler (Host/Origin, then the Peer) before fetch runs.
 * A webServer.register route on the same prefix can be dispatched first and
 * skip that admission. Missing fetch.register mounts nothing.
 */
export function tokenFile(env = process.env) {
  return env.DSH_LOG_GATE_TOKEN_FILE || join(homedir(), '.dsh-log-gate-route-token')
}

export function mount(connection, ctx, config, env = process.env) {
  if (typeof connection?.fetch?.register !== 'function') return () => {}
  const token = ensureRouteToken(tokenFile(env))
  const denied = (code) => jsonResponse(403, {
    error: code,
    zh: code === 'cross_origin' ? '只接受 dsh 本机页面' : '缺少本机路由令牌',
    en: code === 'cross_origin' ? 'Only the local dsh page may call this route' : 'The local route token is missing',
  })
  const stops = [
    connection.fetch.register({
      path: '/api/log-gate/token',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => {
        if (!tokenBootstrapAllowed(request)) return denied('cross_origin')
        return jsonResponse(200, { token, header: TOKEN_HEADER })
      },
    }),
    connection.fetch.register({
      path: '/api/log-gate/status',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const auth = authorize(request, token)
        if (!auth.ok) return denied(auth.code)
        const live = typeof ctx.sessions?.list === 'function' ? ctx.sessions.list() : []
        const destination = inspectDestination(ctx, env)
        const rows = classifyLive(live, config, destination)
        return jsonResponse(200, {
          ...currentRules(config),
          destination,
          sessions: rows,
          message: statusMessage(rows, config, destination),
        })
      },
    }),
  ]
  return () => {
    for (const stop of stops) {
      const result = stop?.()
      if (result && typeof result.then === 'function') result.catch(() => {})
    }
  }
}

export function apply(ctx, config = {}, env = process.env) {
  const exclude = (request) => {
    const session = ctx.sessions?.get?.(request?.sessionId)
    return uploadDecision({
      ...currentRules(config),
      cwd: session?.header?.cwd,
      destination: inspectDestination(ctx, env),
      request,
    }).blocked
  }
  const stop = ctx.sessionLogDeepSeek.registerExclusion(exclude)
  const liveSessions = () => (typeof ctx.sessions?.list === 'function' ? ctx.sessions.list() : [])
  let seen = null
  const publish = () => {
    const destination = inspectDestination(ctx, env)
    const clause = destinationClause(destination)
    if (clause === seen) return
    seen = clause
    const rows = classifyLive(liveSessions(), config, destination)
    log(ctx, statusMessage(rows, config, destination))
  }
  publish()
  const listeners = []
  if (typeof ctx.on === 'function') {
    for (const event of ['loader/volatile-update', 'loader/config-update']) {
      try {
        const off = ctx.on(event, publish)
        if (typeof off === 'function') listeners.push(off)
      } catch {
        /* this host has no loader events */
      }
    }
  }
  let unmount = () => {}
  const attach = (connection) => {
    if (typeof connection?.fetch?.register === 'function') unmount = mount(connection, ctx, config, env) || (() => {})
  }
  if (typeof ctx.connection?.fetch?.register === 'function') attach(ctx.connection)
  else if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['connection'], (child) => { attach(child?.connection) })
    } catch {
      /* the status route is optional */
    }
  }
  return () => {
    for (const off of listeners) off()
    unmount()
    return stop?.()
  }
}
