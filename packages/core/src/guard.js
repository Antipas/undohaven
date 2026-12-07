import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { hostVersionSkew, platformExcludesHost } from './doctor-compat.js'
import { HouhuiError } from './errors.js'
import { writeReplacing } from './safe-write.js'
import { FRAMEWORK_EVENT_TYPES } from './event-types.js'
import { applyDisabledFlags } from './plugins.js'
import { escapesTree } from './scan.js'

const PRE_STEP = /pre-step/
const SURFACE_APPEND = /append\s*\(\s*(['"`])(user\/message|assistant\/message|developer\/message|tool\/result)\1/
const SESSION_APPEND = /(?:session|sessions)\.append\s*\(\s*(['"`])([^'"`]+)\1/g
const SOURCE_EXT = /\.(?:[cm]?js|jsx|ts|tsx|mjs)$/i
const RISK_FILES = 200
const RISK_BYTES = 256 * 1024

/**
 * Smallest check for a plugin that appends a surface message from agent/pre-step.
 * That write lands before the protected system head on a new session.
 * `system/message` is not the pattern. A hit is a warning on scan and a block
 * on `guard preflight`, which is the before-install intercept.
 */
export function sessionBreakHits(source, file = 'plugin') {
  const text = String(source || '')
  if (!PRE_STEP.test(text) || !SURFACE_APPEND.test(text)) return []
  const lines = text.split('\n')
  const hits = []
  const seen = new Set()
  const add = (line) => {
    const key = String(line)
    if (seen.has(key)) return
    seen.add(key)
    hits.push({ file, line, pattern: 'pre-step-surface-append' })
  }
  for (let i = 0; i < lines.length; i += 1) {
    if (!PRE_STEP.test(lines[i])) continue
    const from = Math.max(0, i - 80)
    const to = Math.min(lines.length, i + 81)
    const at = lines.slice(from, to).findIndex((line) => SURFACE_APPEND.test(line))
    if (at >= 0) add(from + at + 1)
    const named = /pre-step['"`]?\s*,\s*([A-Za-z_$][\w$]*)/.exec(lines[i])
    if (!named) continue
    const start = lines.findIndex((line) => new RegExp(`(?:function\\s+${named[1]}\\b|\\b${named[1]}\\s*=\\s*(?:async\\s*)?(?:function|\\())`).test(line))
    if (start < 0) continue
    const body = lines.slice(start, start + 120)
    const bodyAt = body.findIndex((line) => SURFACE_APPEND.test(line))
    if (bodyAt >= 0) add(start + bodyAt + 1)
  }
  return hits
}

const INBOX_CALL = /\.\s*(followup|steer|inject|send)\s*\(/g

function inboxArgument(text, openParen) {
  const slice = text.slice(openParen, openParen + 700)
  const brace = slice.indexOf('{')
  if (brace < 0 || brace > 80) return 'unseen'
  const between = slice.slice(0, brace)
  if (/createUserMessage\s*\(\s*$/.test(between) || /createMessage\s*\(\s*$/.test(between)) return 'ok'
  let depth = 0
  let end = brace
  for (; end < slice.length; end += 1) {
    if (slice[end] === '{') depth += 1
    else if (slice[end] === '}') {
      depth -= 1
      if (depth === 0) break
    }
  }
  const body = slice.slice(brace, end + 1)
  if (/\brole\s*:/.test(body) && /\bid\s*:/.test(body)) return 'ok'
  return 'missing'
}

/** Every inbox call. `inbox-missing-role` is a literal that omits role or id. */
export function inboxCallHits(source, file = 'plugin') {
  const text = String(source || '')
  const hits = []
  const re = new RegExp(INBOX_CALL.source, 'g')
  let match
  while ((match = re.exec(text))) {
    const openParen = match.index + match[0].length - 1
    const verdict = inboxArgument(text, openParen)
    const line = text.slice(0, match.index).split('\n').length
    hits.push({
      file,
      line,
      call: match[1],
      pattern: verdict === 'missing' ? 'inbox-missing-role' : (verdict === 'ok' ? 'inbox-call' : 'inbox-unseen-role'),
    })
    if (hits.length >= 8) break
  }
  return hits
}

export function inboxShapeHits(source, file = 'plugin') {
  return inboxCallHits(source, file).filter((hit) => hit.pattern === 'inbox-missing-role')
}

/**
 * A plugin that session.append()s a type outside the framework vocabulary
 * makes validateStoredEvents reject the whole log. `ignorable: true` is the
 * host's own escape and is not flagged. A red hit blocks install.
 */
export function foreignEventHits(source, file = 'plugin') {
  const text = String(source || '')
  const hits = []
  const seen = new Set()
  const re = new RegExp(SESSION_APPEND.source, 'g')
  let match
  while ((match = re.exec(text))) {
    const quote = match[1]
    const raw = match[2]
    const dynamic = quote === '`' && raw.includes('${')
    const type = dynamic ? '*' : raw
    if (!dynamic && FRAMEWORK_EVENT_TYPES.has(type)) continue
    let depth = 0
    let started = false
    let end = Math.min(text.length, match.index + 500)
    for (let i = match.index; i < end; i += 1) {
      const ch = text[i]
      if (ch === '(') {
        depth += 1
        started = true
      } else if (ch === ')') {
        depth -= 1
        if (started && depth === 0) {
          end = i
          break
        }
      }
    }
    const tail = text.slice(match.index, end)
    if (!dynamic && /ignorable\s*:\s*true/.test(tail)) continue
    const line = text.slice(0, match.index).split('\n').length
    const key = `${line}:${type}`
    if (seen.has(key)) continue
    seen.add(key)
    hits.push({ file, line, pattern: 'foreign-event-append', type, dynamic })
  }
  return hits
}

async function collectSourceHits(dir, pick) {
  const hits = []
  let seen = 0
  let incomplete = false
  async function walk(current) {
    if (incomplete) return
    let entries = []
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      if (entry.isSymbolicLink()) continue
      const abs = join(current, entry.name)
      if (entry.isDirectory()) {
        if (await escapesTree(current, abs)) continue
        await walk(abs)
        continue
      }
      if (!entry.isFile() || !SOURCE_EXT.test(entry.name)) continue
      seen += 1
      if (seen > RISK_FILES) {
        incomplete = true
        return
      }
      let buf
      try {
        buf = await readFile(abs)
      } catch {
        continue
      }
      if (buf.length > RISK_BYTES) {
        incomplete = true
        continue
      }
      const rel = relative(dir, abs).replaceAll('\\', '/')
      hits.push(...pick(buf.toString('utf8'), rel))
      if (hits.length >= 8) return
    }
  }
  await walk(dir)
  return { hits, incomplete }
}

async function collectPluginRisks(dir) {
  const hits = []
  let seen = 0
  let incomplete = false
  async function walk(current) {
    if (incomplete) return
    let entries = []
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      if (entry.isSymbolicLink()) continue
      const abs = join(current, entry.name)
      if (entry.isDirectory()) {
        if (await escapesTree(current, abs)) continue
        await walk(abs)
        continue
      }
      if (!entry.isFile() || !SOURCE_EXT.test(entry.name)) continue
      seen += 1
      if (seen > RISK_FILES) {
        incomplete = true
        return
      }
      let buf
      try {
        buf = await readFile(abs)
      } catch {
        continue
      }
      if (buf.length > RISK_BYTES) {
        incomplete = true
        continue
      }
      const text = buf.toString('utf8')
      hits.push(...sessionBreakHits(text, abs))
      hits.push(...foreignEventHits(text, abs))
    }
  }
  await walk(dir)
  return { hits, incomplete }
}

export async function foreignTypeOwners(plugins) {
  const owners = new Map()
  for (const plugin of plugins || []) {
    if (!plugin || !plugin.dir || !plugin.name) continue
    let found
    try {
      found = await collectPluginRisks(plugin.dir)
    } catch {
      continue
    }
    for (const hit of found.hits) {
      if (hit.pattern !== 'foreign-event-append' || !hit.type || hit.type === '*') continue
      const list = owners.get(hit.type) || []
      if (!list.includes(plugin.name)) list.push(plugin.name)
      owners.set(hit.type, list)
    }
  }
  return owners
}

function preflightCopy(hits, incomplete) {
  const block = hits.length > 0
  const patterns = [...new Set(hits.map((hit) => hit.pattern))]
  const red = patterns.includes('foreign-event-append')
  const surface = patterns.includes('pre-step-surface-append')
  const types = [...new Set(hits.filter((hit) => hit.pattern === 'foreign-event-append').map((hit) => hit.type || '*'))]
  const listed = types.join(', ')
  let zh
  let en
  if (red && surface) {
    zh = `红：这个插件会追加框架之外的事件类型（${listed}），也会在新会话的第一轮把 surface 写坏。安装已拦截。`
    en = `Red: this plugin appends an event type outside the framework (${listed}) and may break a new session on the first turn. Install is blocked.`
  } else if (red) {
    zh = `红：这个插件会追加框架之外的事件类型（${listed}）。会话会在 validateStoredEvents 整份打不开。安装已拦截。`
    en = `Red: this plugin appends an event type outside the framework (${listed}). The session then fails validateStoredEvents and will not open. Install is blocked.`
  } else if (surface) {
    zh = '这个插件可能在新会话的第一轮把 surface 写坏。安装已拦截。'
    en = 'This plugin may break a new session on the first turn by appending a surface event from agent/pre-step. Install is blocked.'
  } else if (incomplete) {
    zh = '没有在已读的源码里看到这个写法，但包没有读完，不能当成安全。'
    en = 'The checked files did not show that pattern, but the package was not read completely, so this is not a clean bill.'
  } else {
    zh = '没有看到会弄坏新会话的 pre-step surface 写入，也没有看到框架之外的事件类型。'
    en = 'No session-breaking pre-step surface append was found, and no event type outside the framework was appended.'
  }
  return {
    block,
    level: red ? 'red' : (block ? 'block' : null),
    incomplete: incomplete && !block,
    pattern: surface ? 'pre-step-surface-append' : (red ? 'foreign-event-append' : null),
    patterns,
    types,
    hits: hits.slice(0, 8),
    zh,
    en,
  }
}

async function readPluginManifest(dir) {
  try {
    const text = (await readFile(join(dir, 'package.json'))).toString('utf8').replace(/^\uFEFF/, '')
    const manifest = JSON.parse(text)
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return null
    return manifest
  } catch {
    return null
  }
}

export async function preflightPlugin(dir, opts = {}) {
  if (!dir || typeof dir !== 'string') {
    throw new HouhuiError('need_plugin', '用法：undohaven guard preflight <插件目录>', 'Usage: undohaven guard preflight <plugin-dir>')
  }
  const { hits, incomplete } = await collectPluginRisks(dir)
  const base = preflightCopy(hits, incomplete)
  const manifest = await readPluginManifest(dir)
  const platform = opts.platform || process.platform
  const clash = manifest ? platformExcludesHost(manifest, platform) : null
  const official = typeof manifest?.name === 'string' && manifest.name.startsWith('@deepseek-ai/')
  const platformBlock = !!(clash && official)
  const platformWarn = !!(clash && !official)
  const skew = hostVersionSkew(manifest, opts.hostVersion)
  const inbox = await collectSourceHits(dir, inboxShapeHits)
  const inboxFlag = inbox.hits.length > 0
  const block = base.block || platformBlock
  const warn = !block && (platformWarn || skew.length > 0)
  const name = manifest?.name || 'plugin'
  const platforms = clash ? clash.platforms.join(', ') : ''
  const host = clash?.platform || platform
  let { zh, en, pattern } = base
  if (platformBlock && base.block) {
    zh = `${base.zh}另外 ${name} 声明只支持 ${platforms}，当前宿主是 ${host}。官方插件安装已拦截，避免依赖盖住宿主自带的包。`
    en = `${base.en} ${name} declares Host platforms ${platforms} and this host is ${host}. This official plugin is blocked before install so its dependencies cannot replace the host packages.`
  } else if (platformBlock) {
    pattern = 'unsupported-official-platform'
    zh = `${name} 声明只支持 ${platforms}，当前宿主是 ${host}。这是官方插件，安装已拦截，避免它的依赖盖住宿主自带的包。`
    en = `${name} declares Host platforms ${platforms} and this host is ${host}. This official plugin is blocked before install so its dependencies cannot replace the host packages.`
  } else if (!base.block && platformWarn) {
    zh = `${name} 声明只支持 ${platforms}，当前宿主是 ${host}。这不是官方包，安装没有拦截，但它的依赖仍可能留在 profile 里。`
    en = `${name} declares Host platforms ${platforms} and this host is ${host}. It is not an official package, so install is not blocked. Dependencies it installs can still stay in the profile.`
  } else if (!base.block && skew.length) {
    zh = `${name} 把宿主包钉在 ${skew.join(', ')}，和当前宿主 ${opts.hostVersion} 不一致。安装没有拦截，装上之后可能顶替宿主的同名包。`
    en = `${name} pins host packages at ${skew.join(', ')}, which is not this host ${opts.hostVersion}. Install is not blocked. Those dependencies can still replace the host copies.`
  }
  if (inboxFlag) {
    zh = `${zh} 这个插件调用了 inbox（followup/steer/inject/send），对象里没有 role 或 id。安装没有硬拦。写入侧可以用 dsh plugin add github:argszero/dsh-message-shape-guard#v0.1.0。`
    en = `${en} This plugin calls the inbox API (followup/steer/inject/send) without role or id. Install is not hard-blocked. For write-side prevention: dsh plugin add github:argszero/dsh-message-shape-guard#v0.1.0.`
    if (!block && !pattern) pattern = 'inbox-missing-role'
  }
  return {
    ...base,
    block,
    warn,
    inboxFlag,
    incomplete: (incomplete || inbox.incomplete) && !block && !inboxFlag,
    pattern,
    platform: clash ? { name, platforms: clash.platforms, platform: host, official } : null,
    skew,
    inboxHits: inbox.hits.slice(0, 8),
    zh,
    en,
  }
}

export async function suspectInboxPlugins(dshHome) {
  const plugins = await listInstalledPlugins(dshHome)
  const rows = []
  for (const plugin of plugins) {
    if (!plugin.dir) continue
    const found = await collectSourceHits(plugin.dir, inboxCallHits)
    if (!found.hits.length) continue
    let mtimeMs = 0
    try {
      mtimeMs = (await stat(plugin.dir)).mtimeMs
    } catch {
      mtimeMs = 0
    }
    rows.push({
      name: plugin.name,
      version: plugin.version,
      profile: plugin.profile,
      installedAt: mtimeMs ? new Date(mtimeMs).toISOString() : null,
      mtimeMs,
      calls: [...new Set(found.hits.map((hit) => hit.call))],
      missingIdentity: found.hits.some((hit) => hit.pattern === 'inbox-missing-role'),
      files: [...new Set(found.hits.map((hit) => hit.file))].slice(0, 4),
    })
  }
  rows.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return rows.slice(0, 8).map(({ mtimeMs, ...row }) => row)
}

export const GUARD_SEED = [
  {
    name: 'dsh-plugin-blender-3d',
    versions: ['0.2.1'],
    id: 'GHSA-c7hg-7rf4-q54h',
    mal: 'MAL-2026-18321',
    url: 'https://github.com/advisories/GHSA-c7hg-7rf4-q54h',
    summary: 'Malicious postinstall in dsh-plugin-blender-3d 0.2.1.',
  },
]

const WATCH = new Set(['shell', 'credentials', 'network'])
const WEEK_MS = 7 * 24 * 60 * 60 * 1000

function baselinePath(dataDir) {
  return join(dataDir, 'guard-baseline.json')
}

function cachePath(dataDir) {
  return join(dataDir, 'guard-blocklist.json')
}

export function matchBlock(entries, name, version) {
  return (entries || []).find((entry) => entry.name === name && (entry.versions || []).includes(version)) || null
}

export function declaredFromManifest(manifest) {
  const permissions = manifest?.dshhub?.permissions || {}
  const network = []
  if (Array.isArray(permissions.network)) network.push(...permissions.network.filter((item) => typeof item === 'string'))
  else if (permissions.network && typeof permissions.network === 'object') network.push(...Object.keys(permissions.network))
  const capabilities = []
  if (network.length) capabilities.push('network')
  for (const [key, value] of Object.entries(permissions)) {
    if (key === 'network') continue
    if (value) capabilities.push(String(key))
  }
  return { capabilities, destinations: network }
}

export function diffCapabilities(before, after) {
  const prevCaps = new Set(before?.capabilities || [])
  const nextCaps = after?.capabilities || []
  const added = nextCaps.filter((item) => !prevCaps.has(item))
  const prevScripts = new Set(before?.buildScripts || [])
  const installScripts = (after?.buildScripts || []).filter((item) => !prevScripts.has(item))
  const prevHosts = new Set(before?.destinations || [])
  const domains = (after?.destinations || []).filter((item) => item && !prevHosts.has(item))
  return {
    capabilities: added,
    shell: added.includes('shell'),
    credentials: added.includes('credentials'),
    network: added.includes('network'),
    installScripts,
    domains,
    watched: added.filter((item) => WATCH.has(item)),
  }
}

async function walkFiles(root, dir, out) {
  let entries = []
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    if (entry.isSymbolicLink()) continue
    const abs = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (await escapesTree(dir, abs)) continue
      await walkFiles(root, abs, out)
    } else if (entry.isFile()) out.push(abs)
  }
}

export async function hashDirectory(root) {
  const files = []
  await walkFiles(root, root, files)
  files.sort()
  const hash = createHash('sha256')
  for (const file of files) {
    hash.update(relative(root, file).replaceAll('\\', '/'))
    hash.update('\0')
    hash.update(await readFile(file))
    hash.update('\0')
  }
  return hash.digest('hex')
}

export async function listInstalledPlugins(dshHome) {
  const root = join(dshHome, 'profiles')
  let profiles = []
  try {
    profiles = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return []
  }
  const plugins = []
  for (const entry of profiles) {
    if (!entry.isDirectory()) continue
    const profileDir = join(root, entry.name)
    let pkg = null
    try {
      pkg = JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8'))
    } catch {
      continue
    }
    for (const [name, spec] of Object.entries(pkg.dependencies || {})) {
      const dir = join(profileDir, 'node_modules', ...name.split('/'))
      let manifest = null
      try {
        manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
      } catch {
        continue
      }
      const keywords = Array.isArray(manifest.keywords) ? manifest.keywords : []
      const isPlugin = !!manifest.dsh || keywords.includes('dsh-plugin') || name.startsWith('dsh-')
      if (!isPlugin) continue
      plugins.push({
        name,
        version: String(manifest.version || spec),
        dir,
        profile: entry.name,
        spec: typeof spec === 'string' ? spec : name,
        declared: declaredFromManifest(manifest),
      })
    }
  }
  return plugins
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

export async function readBaseline(dataDir) {
  return (await readJson(baselinePath(dataDir))) || { scannedAt: null, plugins: {} }
}

async function writeJson(file, value) {
  await mkdir(join(file, '..'), { recursive: true })
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
}

export async function loadBlocklist({ apiBase, tier, dataDir, fetchImpl = globalThis.fetch, now = Date.now() }) {
  const cached = await readJson(cachePath(dataDir))
  const age = cached?.fetchedAt ? now - Date.parse(cached.fetchedAt) : Infinity
  const limit = tier === 'pro' ? 0 : WEEK_MS
  if (cached && age < limit) return { ...cached, source: 'cache' }
  if (apiBase) {
    try {
      const response = await fetchImpl(`${String(apiBase).replace(/\/$/, '')}/v1/guard/blocklist`)
      if (response.ok) {
        const body = await response.json()
        const next = { fetchedAt: new Date(now).toISOString(), entries: body.entries || GUARD_SEED, source: 'network' }
        await writeJson(cachePath(dataDir), next)
        return next
      }
    } catch {
      /* keep the seed or the stale cache */
    }
  }
  if (cached) return { ...cached, source: 'stale' }
  return { fetchedAt: new Date(now).toISOString(), entries: GUARD_SEED, source: 'seed' }
}

async function defaultAudit(plugin) {
  const { auditPlugin, collectPlugin } = await import('dsh-trust-check')
  const spec = `npm:${plugin.name}@${plugin.version}`
  const report = auditPlugin(collectPlugin(plugin.dir, spec))
  return {
    capabilities: report.capabilities || [],
    destinations: (report.destinations || []).map((item) => item.value).filter(Boolean),
    buildScripts: report.buildScripts || [],
    redLines: report.redLines || [],
  }
}

export async function disableBlocked(dshHome, plugin) {
  const patchPath = join(dshHome, 'profiles', plugin.profile, 'cordis.patch.yml')
  let text = ''
  try {
    text = await readFile(patchPath, 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const next = applyDisabledFlags(text, [{ id: plugin.name, name: plugin.name, disabled: true }])
  await mkdir(join(dshHome, 'profiles', plugin.profile), { recursive: true })
  const placed = await writeReplacing(patchPath, next.endsWith('\n') ? next : `${next}\n`)
  if (!placed.ok) {
    throw new HouhuiError(
      'hard_link',
      `没有改 cordis.patch.yml，它是硬链接（nlink ${placed.nlink}）。没有顺着链接改到别的文件。`,
      placed.warning || 'Skipped a hard link.',
    )
  }
}

export async function scanGuard(opts) {
  const tier = opts.tier === 'pro' ? 'pro' : 'free'
  const plugins = opts.plugins || await listInstalledPlugins(opts.dshHome)
  const blocklist = opts.blocklist || await loadBlocklist(opts)
  const previous = opts.previous || await readBaseline(opts.dataDir)
  const auditOf = opts.audit || defaultAudit
  const changes = []
  const blocked = []
  const sessionRisk = []
  const next = { scannedAt: new Date().toISOString(), tier, plugins: {} }
  for (const plugin of plugins) {
    const hash = plugin.dir ? await hashDirectory(plugin.dir) : null
    const audit = plugin.dir ? await auditOf(plugin) : { capabilities: [], destinations: [], buildScripts: [], redLines: [] }
    const declared = plugin.declared || { capabilities: [], destinations: [] }
    audit.capabilities = [...new Set([...(audit.capabilities || []), ...declared.capabilities])]
    audit.destinations = [...new Set([...(audit.destinations || []), ...declared.destinations])]
    const before = previous.plugins?.[plugin.name] || null
    const changed = !!before && (before.version !== plugin.version || before.hash !== hash)
    const delta = before ? diffCapabilities(before, audit) : diffCapabilities({ capabilities: [], destinations: [], buildScripts: [] }, audit)
    let pinnedId = null
    let snapshotId = before?.snapshotId || null
    if (tier === 'pro' && changed && before?.snapshotId && opts.pinSnapshot) {
      const pinned = await opts.pinSnapshot(before.snapshotId, plugin)
      pinnedId = pinned?.id || before.snapshotId
    }
    if (tier === 'pro' && opts.createSnapshot && (!before || changed)) {
      const snap = await opts.createSnapshot(plugin, { changed })
      snapshotId = snap.id
    }
    const hit = matchBlock(blocklist.entries, plugin.name, plugin.version)
    if (hit) {
      blocked.push({ name: plugin.name, version: plugin.version, profile: plugin.profile, advisory: hit })
      if (opts.disable !== false) await disableBlocked(opts.dshHome, plugin)
    }
    const risks = []
    let level = null
    if (plugin.dir) {
      try {
        const checked = await collectPluginRisks(plugin.dir)
        const found = [...new Set(checked.hits.map((hit) => hit.pattern))]
        if (found.includes('pre-step-surface-append')) risks.push('pre-step-surface-append')
        if (found.includes('foreign-event-append')) risks.push('foreign-event-append')
        const inbox = await collectSourceHits(plugin.dir, inboxShapeHits)
        if (inbox.hits.length) risks.push('inbox-missing-role')
        if (found.includes('foreign-event-append')) level = 'red'
        else if (risks.includes('pre-step-surface-append')) level = 'block'
      } catch {
        level = null
      }
    }
    for (const pattern of risks) {
      sessionRisk.push({
        name: plugin.name,
        version: plugin.version,
        profile: plugin.profile,
        pattern,
        patterns: risks,
        level,
      })
    }
    const risk = risks[0] || null
    const history = Array.isArray(before?.history) ? before.history.slice() : []
    if (snapshotId && !history.some((item) => item.snapshotId === snapshotId)) {
      history.push({
        snapshotId,
        version: plugin.version,
        spec: plugin.spec || plugin.version,
        profile: plugin.profile,
        at: next.scannedAt,
      })
    }
    if (history.length > 40) history.splice(0, history.length - 40)
    if (changed || !before) {
      changes.push({
        name: plugin.name,
        from: before?.version || null,
        to: plugin.version,
        pinnedId,
        delta,
        declared: audit.destinations,
      })
    }
    next.plugins[plugin.name] = {
      version: plugin.version,
      hash,
      profile: plugin.profile,
      spec: plugin.spec || plugin.version,
      capabilities: audit.capabilities,
      destinations: audit.destinations,
      buildScripts: audit.buildScripts,
      redLines: audit.redLines,
      snapshotId,
      pinnedId: pinnedId || before?.pinnedId || null,
      history,
      sessionRisk: risk,
    }
  }
  await writeJson(baselinePath(opts.dataDir), next)
  return { tier, changes, blocked, sessionRisk, baseline: next, blocklist }
}

export async function listPluginHistory(dataDir, name) {
  const baseline = await readBaseline(dataDir)
  return baseline.plugins?.[name]?.history || []
}

export async function notePluginPoints(dataDir, snapshotId, pluginState) {
  if (!snapshotId || !pluginState?.profiles) return []
  const baseline = await readBaseline(dataDir)
  baseline.plugins = baseline.plugins || {}
  const noted = []
  const at = new Date().toISOString()
  for (const [profile, body] of Object.entries(pluginState.profiles)) {
    for (const [name, spec] of Object.entries(body.dependencies || {})) {
      const row = baseline.plugins[name] || { version: spec, profile, history: [] }
      row.history = Array.isArray(row.history) ? row.history : []
      row.profile = row.profile || profile
      row.spec = spec
      if (!row.history.some((item) => item.snapshotId === snapshotId && item.spec === spec)) {
        row.history.push({ snapshotId, version: String(spec), spec, profile, at })
        noted.push(name)
      }
      if (row.history.length > 40) row.history.splice(0, row.history.length - 40)
      row.snapshotId = snapshotId
      baseline.plugins[name] = row
    }
  }
  await writeJson(baselinePath(dataDir), baseline)
  return noted
}

function historyPoint(record, to) {
  const history = record?.history || []
  if (!to) return null
  return history.find((item) => item.snapshotId === to || item.version === to || item.spec === to) || null
}

export async function rollbackGuard(opts) {
  if (opts.tier !== 'pro') {
    throw new HouhuiError('pro_required', '一键回滚是专业版功能。https://undohaven.com/zh/pricing?utm_source=cli', 'One-click rollback is a Pro feature. https://undohaven.com/pricing?utm_source=cli', { exitCode: 4 })
  }
  const baseline = await readBaseline(opts.dataDir)
  const record = baseline.plugins?.[opts.name]
  const picked = historyPoint(record, opts.to)
  const id = picked?.snapshotId || (opts.to ? null : (record?.pinnedId || record?.snapshotId))
  if (!id) {
    throw new HouhuiError('no_guard_snapshot', '还没有这个插件的这个回滚点。', 'There is no rollback point for this plugin.', { exitCode: 1 })
  }
  const restored = opts.applyPlugin
    ? await opts.applyPlugin({ id, name: opts.name, point: picked })
    : await opts.restore({ id, scope: 'config' })
  const limitation = 'Rollback restores that plugin package spec from the chosen snapshot. It cannot remove OS-level persistence such as a systemd unit, a cron entry, or a process that already started.'
  return { id, restored, limitation, point: picked }
}

export const ROLLBACK_LIMIT = 'This restores the plugin package spec and the dsh config directory. It cannot remove OS-level persistence.'
