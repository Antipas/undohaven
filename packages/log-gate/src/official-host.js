/**
 * Session-log upload follows the DeepSeek Messages base URL.
 * dsh attaches `dsh_session_log` inside that adapter and does not check the host.
 * `registerExclusion` sees sessionId and an optional purpose, not the request URL.
 * The resolved base URL is the destination: explicit route `baseURL`, then
 * `DEEPSEEK_BASE_URL` from the launch snapshot, then the official root.
 *
 * Allowlist, from the public client (packages/llm/llm-deepseek/src/config.ts
 * PUBLIC_BASE_URL `https://api.deepseek.com/anthropic`, and the account
 * inferenceOrigin default `https://api.deepseek.com`):
 *   api.deepseek.com
 */

export const OFFICIAL_API_HOSTS = Object.freeze([
  'api.deepseek.com',
])

/** Messages root used when a route sets no baseURL and DEEPSEEK_BASE_URL is unset. */
export const OFFICIAL_MESSAGES_ROOT = 'https://api.deepseek.com/anthropic'

export const BASE_URL_ENV = 'DEEPSEEK_BASE_URL'

const MESSAGES_PACKAGES = new Set([
  '@deepseek-ai/dsh-llm-deepseek',
  '@deepseek-ai/dsh-llm-deepseek-api-key',
  '@deepseek-ai/dsh-llm-deepseek-account',
])

const MESSAGES_IDS = new Set([
  'llm-deepseek',
  'llm-deepseek-account',
])

const REQUEST_URL_KEYS = ['baseURL', 'baseUrl', 'endpoint', 'url']

export function isOfficialApiHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/\.+$/, '')
  return OFFICIAL_API_HOSTS.includes(host)
}

/**
 * Classify one absolute HTTP(S) URL.
 * The label keeps origin and path. Userinfo, query, and fragment stay out of it.
 */
export function classifyDestinationUrl(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) return { kind: 'empty' }
  let url
  try {
    url = new URL(text)
  } catch {
    return { kind: 'unreadable' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { kind: 'unreadable' }
  const host = url.hostname.replace(/\.+$/, '').toLowerCase()
  if (!host) return { kind: 'unreadable' }
  const path = url.pathname && url.pathname !== '/' ? url.pathname : ''
  const label = `${url.origin}${path}`.slice(0, 200)
  if (!isOfficialApiHost(host)) return { kind: 'relay', label, host }
  return { kind: 'official', label, host }
}

function plainConfigValue(value) {
  if (value === undefined || value === null) return { kind: 'empty' }
  if (typeof value === 'string') return { kind: 'string', value: value.trim() }
  if (typeof value === 'object' && typeof value.get === 'function') {
    try {
      const got = value.get()
      if (got === undefined || got === null) return { kind: 'empty' }
      if (typeof got !== 'string') return { kind: 'unreadable' }
      return { kind: 'string', value: got.trim() }
    } catch {
      return { kind: 'unreadable' }
    }
  }
  return { kind: 'unreadable' }
}

function localId(entry) {
  const raw = entry?.options?.id || entry?.id || ''
  const text = String(raw)
  const parts = text.split(':')
  return parts[parts.length - 1] || text
}

export function isSessionLogRoute(entry) {
  const name = String(entry?.options?.name || entry?.name || '')
  if (MESSAGES_PACKAGES.has(name)) return true
  if (name) return false
  return MESSAGES_IDS.has(localId(entry))
}

function entryDisabled(entry) {
  if (!entry || typeof entry !== 'object') return false
  if (entry.disabled === true) return true
  return entry.options?.disabled === true
}

function entryBaseURL(entry) {
  const config = entry?.options?.config || entry?.config
  if (!config || typeof config !== 'object') return undefined
  return config.baseURL
}

function listLoaderEntries(loader) {
  if (!loader || typeof loader !== 'object') return null
  try {
    if (typeof loader.entries === 'function') return [...loader.entries()]
  } catch {
    return null
  }
  if (!loader.store || typeof loader.store !== 'object') return null
  const out = []
  const walk = (tree) => {
    if (!tree?.store || typeof tree.store !== 'object') return
    for (const entry of Object.values(tree.store)) {
      out.push(entry)
      if (entry?.subtree) walk(entry.subtree)
    }
  }
  try {
    walk(loader)
  } catch {
    return null
  }
  return out
}

function readService(ctx, name) {
  try {
    if (typeof ctx?.get === 'function') {
      const value = ctx.get(name)
      if (value !== undefined) return value
    }
  } catch {
    /* this context does not expose the service */
  }
  try {
    const value = ctx?.[name]
    if (value !== undefined) return value
  } catch {
    /* missing cordis services throw on property access */
  }
  return undefined
}

function snapshotBaseURL(snapshot) {
  if (!snapshot || typeof snapshot.get !== 'function') return { present: false, value: null }
  try {
    const entry = snapshot.get(BASE_URL_ENV)
    const raw = typeof entry === 'string' ? entry : entry?.value
    if (typeof raw !== 'string') return { present: true, value: null }
    const value = raw.trim()
    return { present: true, value: value || null }
  } catch {
    return { present: true, value: null, failed: true }
  }
}

/**
 * DEEPSEEK_BASE_URL the Messages adapter would read.
 * A launch snapshot wins over process.env, including when the variable is absent there.
 */
export function readEnvBaseURL(ctx, env = process.env) {
  const snapshot = snapshotBaseURL(readService(ctx, 'launchEnvironment'))
  if (snapshot.present) return { value: snapshot.value, fromSnapshot: true, failed: snapshot.failed === true }
  const raw = env?.[BASE_URL_ENV]
  if (typeof raw !== 'string') return { value: null, fromSnapshot: false, failed: false }
  const value = raw.trim()
  return { value: value || null, fromSnapshot: false, failed: false }
}

function readLoaderRoutes(ctx) {
  const loader = readService(ctx, 'loader')
  const entries = listLoaderEntries(loader)
  if (!entries) return { visible: false, routes: [] }
  const routes = []
  for (const entry of entries) {
    if (!isSessionLogRoute(entry) || entryDisabled(entry)) continue
    routes.push({
      id: localId(entry),
      name: String(entry?.options?.name || entry?.name || ''),
      baseURL: entryBaseURL(entry),
    })
  }
  return { visible: true, routes }
}

function resolveRoute(route, envBaseURL, envFailed) {
  const id = route.id || route.name || 'deepseek'
  const plain = plainConfigValue(route.baseURL)
  if (plain.kind === 'unreadable') {
    return { id, source: 'config', official: false, kind: 'unreadable', label: id }
  }
  const explicit = plain.kind === 'string' && plain.value ? plain.value : ''
  if (!explicit && envFailed) {
    return { id, source: 'env', official: false, kind: 'unreadable', label: id }
  }
  const chosen = explicit || envBaseURL || ''
  const source = explicit ? 'config' : (envBaseURL ? 'env' : 'default')
  if (!chosen) {
    return { id, source: 'default', official: true, kind: 'official', label: OFFICIAL_MESSAGES_ROOT }
  }
  const classified = classifyDestinationUrl(chosen)
  if (classified.kind === 'official') {
    return { id, source, official: true, kind: 'official', label: classified.label }
  }
  if (classified.kind === 'relay') {
    return { id, source, official: false, kind: 'relay', label: classified.label }
  }
  return { id, source, official: false, kind: 'unreadable', label: id }
}

function summarize(action, reason, routes) {
  const labels = []
  for (const route of routes) {
    if (action === 'block' && route.kind !== 'relay') continue
    if (action === 'warn' && route.kind === 'official') continue
    const label = route.label && route.label !== route.id ? `${route.id} ${route.label}` : route.id
    if (label && !labels.includes(label)) labels.push(label)
  }
  return {
    action,
    reason,
    routes: routes.map((route) => ({
      id: route.id,
      source: route.source,
      official: route.official === true,
      label: route.label,
    })),
    labels,
  }
}

/**
 * Decide from routes the caller can actually see.
 * A non-official resolved URL blocks. An unreadable URL warns.
 * One relay route blocks every upload: the exclusion callback cannot tell routes apart.
 */
export function resolveVisibleDestinations(routes, envBaseURL, envFailed = false) {
  const active = (routes || []).filter((route) => route && route.disabled !== true && route.disabled !== 'true')
  if (active.length === 0) {
    return summarize('allow', 'no-route', [])
  }
  const resolved = active.map((route) => resolveRoute(route, envBaseURL || null, envFailed))
  if (resolved.some((route) => route.kind === 'relay')) return summarize('block', 'non-official', resolved)
  if (resolved.some((route) => route.kind === 'unreadable')) return summarize('warn', 'unreadable', resolved)
  return summarize('allow', 'official', resolved)
}

/**
 * Live check. Loader entries make the resolved base URL confident.
 * With no loader, a non-official DEEPSEEK_BASE_URL is only intent: an explicit
 * baseURL could still name the official host, and this process may not be the adapter.
 */
export function inspectDestination(ctx, env = process.env) {
  const envBase = readEnvBaseURL(ctx, env)
  const found = readLoaderRoutes(ctx)
  if (!found.visible) {
    if (envBase.failed) return summarize('warn', 'env-unreadable', [])
    if (!envBase.value) return summarize('allow', 'default', [])
    const classified = classifyDestinationUrl(envBase.value)
    if (classified.kind === 'official') {
      return summarize('allow', 'env-official', [{
        id: 'DEEPSEEK_BASE_URL',
        source: 'env',
        official: true,
        kind: 'official',
        label: classified.label,
      }])
    }
    if (classified.kind === 'relay') {
      return summarize('warn', 'env-intent', [{
        id: 'DEEPSEEK_BASE_URL',
        source: 'env',
        official: false,
        kind: 'relay',
        label: classified.label,
      }])
    }
    return summarize('warn', 'env-unreadable', [])
  }
  return resolveVisibleDestinations(found.routes, envBase.value, envBase.failed)
}

/**
 * A future exclusion request may carry the URL the adapter is about to use.
 * Today's callback only has sessionId and purpose, so this returns null.
 * `block` and `allow` are per request and outrank the configured routes.
 */
export function requestHostDecision(request) {
  if (!request || typeof request !== 'object') return null
  for (const key of REQUEST_URL_KEYS) {
    const value = request[key]
    if (typeof value !== 'string' || !value.trim()) continue
    const classified = classifyDestinationUrl(value)
    if (classified.kind === 'official') return 'allow'
    if (classified.kind === 'relay') return 'block'
  }
  return null
}

export function destinationClause(destination) {
  if (!destination || destination.action === 'allow') {
    const where = destination?.labels?.length ? destination.labels.join('; ') : OFFICIAL_MESSAGES_ROOT
    return `Session-log host: official API (${where}). / 会话日志主机：官方 API（${where}）。`
  }
  if (destination.action === 'block') {
    const where = destination.labels.length ? destination.labels.join('; ') : 'a relay host'
    return `Session-log upload is omitted: ${where} is outside the official API host allowlist. The upload hook cannot see the request URL, so every live session is skipped. / 会话日志上传已跳过：${where} 不在官方 API 主机允许名单里。上传钩子看不到请求地址，因此每个实时会话都跳过。`
  }
  const where = destination.labels.length ? destination.labels.join('; ') : 'the configured endpoint'
  return `Session-log host is unconfirmed (${where}). The upload still proceeds, because this gate cannot prove the request leaves the official API host. / 会话日志主机未能确认（${where}）。上传仍会继续，因为闸门不能证明请求会离开官方 API 主机。`
}

/** Same-line DEEPSEEK_BASE_URL from a dotenv file. Other keys are ignored. */
export function readDotEnvValue(text, name = BASE_URL_ENV) {
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    if (line.slice(0, eq).trim() !== name) continue
    let value = line.slice(eq + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    return value.trim() || null
  }
  return null
}
