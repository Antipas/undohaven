import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { HouhuiError } from './errors.js'
import { createSnapshot, restoreSnapshot } from './engine.js'
import { assertDshStopped } from './lock.js'
import { isSessionFile } from './scan.js'
import { inspectZstd, isZstd, readSessionHeader } from './session.js'
import { atomicWrite } from './store.js'
import { locateOfficialSessionRestore } from './session-repair.js'

/**
 * Cross-machine session path remap.
 *
 * dsh stores the original project in the first frame of the session log
 * (`header.cwd`). `WorkingDirectoryService.ensure` uses that value only as a
 * fallback when the current directory is gone, and then throws
 * `WORKING_DIRECTORY_UNAVAILABLE` if the fallback is gone too. There is no
 * `workspace/relocate` in the public deepseek-harness tree (checked master,
 * 2026-12-06). Pro restore rewrites that header line, and only that line,
 * after the user confirms a mapping.
 *
 * `projectKey` / `encodeSegment` follow
 * `@deepseek-ai/dsh-session-persistence-jsonl` `src/format.ts`
 * (`projectKey`, `encodeSegment`; master blob d717911f). Separator replacement
 * is lossy there on purpose. This file does not copy third-party mover plugins.
 *
 * The first zstd frame must stay exactly one header line
 * (`assertIndependentHeaderFrame` in `src/generation.ts`). Bytes after that
 * frame are not rewritten, so `workspace-root/change` rows stay intact.
 */

const RELOCATE_PACKAGES = ['@deepseek-ai/dsh-api-workspace-controller']
const WORKTREE_SEGMENTS = new Set(['.worktrees', 'worktrees'])

export function encodeSegment(raw) {
  if (raw.length === 0) throw new Error('cannot encode an empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

/** Human-navigable project directory name. Same rules as the host's projectKey. */
export function projectKey(cwd) {
  if (cwd.length === 0) throw new Error('cannot encode an empty project path')
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i += 1) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
      separatorRun = false
    }
  }
  const slug = readable.replace(/^-+/, '') || 'root'
  return `--${slug.slice(0, 251)}--`
}

export function splitPath(input) {
  const raw = String(input || '')
  if (/^[A-Za-z]:/.test(raw)) {
    return {
      style: 'win32',
      prefix: raw.slice(0, 2),
      segments: raw.slice(2).split(/[\\/]+/).filter((part) => part && part !== '.'),
      raw,
    }
  }
  if (raw.startsWith('\\\\') || raw.startsWith('//')) {
    const parts = raw.split(/[\\/]+/).filter(Boolean)
    return {
      style: 'unc',
      prefix: `\\\\${parts[0] || ''}\\${parts[1] || ''}`,
      segments: parts.slice(2),
      raw,
    }
  }
  return {
    style: raw.includes('\\') && !raw.startsWith('/') ? 'win32' : 'posix',
    prefix: '',
    segments: raw.split(/[\\/]+/).filter((part) => part && part !== '.'),
    raw,
  }
}

export function isAbsolutePath(path) {
  if (typeof path !== 'string' || path.length === 0) return false
  if (path.startsWith('/') || path.startsWith('\\')) return true
  return /^[A-Za-z]:/.test(path)
}

function formatPath(style, prefix, segments) {
  if (style === 'unc') return segments.length ? `${prefix}\\${segments.join('\\')}` : prefix
  if (style === 'win32') {
    if (prefix) return segments.length ? `${prefix}\\${segments.join('\\')}` : `${prefix}\\`
    return segments.length ? `\\${segments.join('\\')}` : '\\'
  }
  return `/${segments.join('/')}`
}

function caseFold(path, platform) {
  const parsed = splitPath(path)
  if (parsed.style === 'win32' || parsed.style === 'unc') return true
  if (platform === 'win32' || platform === 'darwin') return true
  if (parsed.segments[0] === 'Users' || parsed.segments[0] === 'Volumes') return true
  return false
}

function eqSeg(a, b, fold) {
  if (a === b) return true
  return fold && a.toLowerCase() === b.toLowerCase()
}

export function pathsEquivalent(a, b, opts = {}) {
  const left = splitPath(a)
  const right = splitPath(b)
  const fold = opts.caseInsensitive === true
    || caseFold(a, opts.platform)
    || caseFold(b, opts.platform)
  if (!eqSeg(left.prefix, right.prefix, fold)) return false
  if (left.segments.length !== right.segments.length) return false
  return left.segments.every((segment, index) => eqSeg(segment, right.segments[index], fold))
}

function foldFor(path, opts) {
  if (opts.caseInsensitive === true) return true
  return caseFold(path, opts.platform)
}

function isPrefix(root, child, opts) {
  const base = splitPath(root)
  const full = splitPath(child)
  const fold = foldFor(root, opts) || foldFor(child, opts)
  if (!eqSeg(base.prefix, full.prefix, fold)) return false
  if (base.segments.length > full.segments.length) return false
  return base.segments.every((segment, index) => eqSeg(segment, full.segments[index], fold))
}

/** Repo root and worktree root when `path` is a checkout under `.worktrees` or `worktrees`. */
export function worktreeLayout(path) {
  const parsed = splitPath(path)
  const idx = parsed.segments.findIndex((part) => WORKTREE_SEGMENTS.has(part))
  if (idx <= 0) return null
  const repo = formatPath(parsed.style, parsed.prefix, parsed.segments.slice(0, idx))
  const nameEnd = Math.min(parsed.segments.length, idx + 2)
  const root = formatPath(parsed.style, parsed.prefix, parsed.segments.slice(0, nameEnd))
  return { repo, root }
}

function mappingBlocked(mapping, path, opts) {
  const layout = worktreeLayout(path)
  if (!layout) return false
  const from = splitPath(mapping.from)
  const repo = splitPath(layout.repo)
  const fold = foldFor(mapping.from, opts) || foldFor(layout.repo, opts)
  if (!eqSeg(from.prefix, repo.prefix, fold)) return false
  if (from.segments.length !== repo.segments.length) return false
  return from.segments.every((segment, index) => eqSeg(segment, repo.segments[index], fold))
}

export function remapPath(path, mappings, opts = {}) {
  let best = null
  let bestLen = -1
  for (const mapping of mappings || []) {
    if (!mapping?.from || !mapping?.to) continue
    if (mappingBlocked(mapping, path, opts)) continue
    if (!isPrefix(mapping.from, path, opts)) continue
    const len = splitPath(mapping.from).segments.length
    if (len >= bestLen) {
      best = mapping
      bestLen = len
    }
  }
  if (!best) return path
  const from = splitPath(best.from)
  const to = splitPath(best.to)
  const src = splitPath(path)
  const rest = src.segments.slice(from.segments.length)
  const style = to.style === 'win32' || to.style === 'unc' ? to.style : 'posix'
  return formatPath(style, to.prefix, [...to.segments, ...rest])
}

export function parseRemapSpec(spec) {
  const text = String(spec ?? '')
  const eq = text.indexOf('=')
  if (eq <= 0 || eq === text.length - 1) {
    throw new HouhuiError('bad_remap', '路径映射要写成 旧路径=新路径', 'A path mapping is old=new')
  }
  const from = text.slice(0, eq)
  const to = text.slice(eq + 1)
  if (/[\n\r\0]/.test(from) || /[\n\r\0]/.test(to)) {
    throw new HouhuiError('bad_remap', '路径映射不能包含换行', 'A path mapping cannot contain a newline')
  }
  if (!isAbsolutePath(from) || !isAbsolutePath(to)) {
    throw new HouhuiError('bad_remap', '路径映射的两边都要是绝对路径', 'Both sides of a path mapping must be absolute')
  }
  return { from, to }
}

function homePrefix(path) {
  const parsed = splitPath(path)
  const [first, second] = parsed.segments
  if ((first === 'Users' || first === 'home') && second) {
    return formatPath(parsed.style, parsed.prefix, [first, second])
  }
  return null
}

async function isDir(path) {
  try {
    const info = await stat(path)
    return info.isDirectory()
  } catch {
    return false
  }
}

async function linkedWorktree(dir) {
  try {
    const git = join(dir, '.git')
    const info = await stat(git)
    if (!info.isFile()) return false
    const text = await readFile(git, 'utf8')
    return text.startsWith('gitdir:')
  } catch {
    return false
  }
}

function separatorVariants(path) {
  const variants = [path]
  if (path.includes('\\')) variants.push(path.replace(/\\/g, '/'))
  if (path.includes('/')) variants.push(path.replace(/\//g, '\\'))
  return [...new Set(variants)]
}

async function findDirectory(path, opts) {
  for (const variant of separatorVariants(path)) {
    if (await isDir(variant)) return variant
  }
  if (!foldFor(path, opts)) return null
  const parsed = splitPath(path)
  if (parsed.style === 'win32' || parsed.style === 'unc') return null
  let current = '/'
  for (const segment of parsed.segments) {
    const exact = join(current, segment)
    if (await isDir(exact)) {
      current = exact
      continue
    }
    let names = []
    try {
      names = await readdir(current)
    } catch {
      return null
    }
    const hit = names.find((name) => name.toLowerCase() === segment.toLowerCase())
    if (!hit) return null
    const next = join(current, hit)
    if (!(await isDir(next))) return null
    current = next
  }
  return parsed.segments.length ? current : null
}

async function retarget(path, mappings, opts) {
  if (typeof path !== 'string' || !isAbsolutePath(path)) {
    return { path, changed: false, reason: 'skip' }
  }
  const found = await findDirectory(path, opts)
  if (found) {
    return { path, changed: false, reason: 'exists', worktree: await linkedWorktree(found), canonical: found }
  }
  const next = remapPath(path, mappings, opts)
  if (next === path) {
    const blocked = (mappings || []).some((mapping) => mappingBlocked(mapping, path, opts) && isPrefix(mapping.from, path, opts))
    return { path, changed: false, reason: blocked || worktreeLayout(path) ? 'worktree' : 'unmapped' }
  }
  const destination = await findDirectory(next, opts)
  return { path: next, changed: true, reason: 'remap', destinationMissing: !destination }
}

async function listLogs(dshHome) {
  const root = join(dshHome, 'sessions')
  const files = []
  async function walk(dir) {
    let entries = []
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) await walk(abs)
      else if (isSessionFile(entry.name)) files.push(abs)
    }
  }
  await walk(root)
  return files
}

function scopeAllows(opts, header, abs, dshHome) {
  if (opts.scope !== 'session') return true
  if (!opts.session) return false
  if (header?.id === opts.session) return true
  const rel = relative(join(dshHome, 'sessions'), abs)
  return rel.split(sep).includes(opts.session) || rel.split('/').includes(opts.session)
}

async function readWorkspace(dshHome) {
  const path = join(dshHome, 'storages', 'workspace.json')
  try {
    const text = await readFile(path, 'utf8')
    return { path, text, doc: JSON.parse(text.replace(/^\uFEFF/, '')) }
  } catch (error) {
    if (error.code === 'ENOENT') return { path, text: null, doc: null }
    if (error instanceof SyntaxError) return { path, text: null, doc: null, broken: true }
    throw error
  }
}

function suggestionsFor(paths, opts) {
  const home = opts.home || homedir()
  const grouped = new Map()
  for (const item of paths) {
    const prefix = homePrefix(item.path)
    if (!prefix) continue
    if (pathsEquivalent(prefix, home, opts)) continue
    if (!grouped.has(prefix)) grouped.set(prefix, { from: prefix, to: home, covers: [] })
    grouped.get(prefix).covers.push(item.path)
  }
  return [...grouped.values()]
}

export async function planPathRemap(opts) {
  const mappings = opts.remap || []
  const platform = opts.platform
  const view = { platform, caseInsensitive: opts.caseInsensitive, home: opts.home }
  const files = await listLogs(opts.dshHome)
  const sessions = []
  const missing = []
  for (const abs of files) {
    const buf = await readFile(abs)
    const header = readSessionHeader(buf, isZstd(buf))
    if (!scopeAllows(opts, header, abs, opts.dshHome)) continue
    const cwd = typeof header?.cwd === 'string' ? header.cwd : null
    if (!cwd) continue
    const outcome = await retarget(cwd, mappings, view)
    sessions.push({ abs, cwd, outcome, id: header.id || null })
    if (outcome.reason !== 'exists' && outcome.reason !== 'skip') missing.push({ path: cwd, ...outcome, session: header.id || null })
  }
  const workspace = await readWorkspace(opts.dshHome)
  const spaces = workspace.doc?.tables?.workspaces
  if (spaces && typeof spaces === 'object') {
    for (const record of Object.values(spaces)) {
      if (!record || typeof record !== 'object') continue
      for (const field of ['path', 'cwd', 'directory', 'root']) {
        if (typeof record[field] !== 'string') continue
        const outcome = await retarget(record[field], mappings, view)
        if (outcome.reason !== 'exists' && outcome.reason !== 'skip') {
          missing.push({ path: record[field], field, ...outcome })
        }
      }
    }
  }
  const unique = []
  const seen = new Set()
  for (const item of missing) {
    if (seen.has(item.path)) continue
    seen.add(item.path)
    unique.push(item)
  }
  const suggestions = suggestionsFor(unique, view)
  return {
    needed: unique.length > 0,
    missing: unique,
    suggestions,
    proposals: mappings.length ? mappings.map((mapping) => ({ ...mapping, explicit: true })) : suggestions,
    sessions,
  }
}

function proRequired() {
  return new HouhuiError(
    'pro_required',
    '换机恢复时重指会话路径是专业版功能：加密备份换到另一台电脑，并在确认后改写路径。免费恢复仍按原路径写回。https://undohaven.com/zh/pricing?utm_source=cli',
    'Remapping session paths during cross-machine restore is a Pro feature: an encrypted backup restored on another computer, with paths rewritten after confirmation. A free restore still writes the original paths. https://undohaven.com/pricing?utm_source=cli',
    { exitCode: 4 },
  )
}

async function callerIsPro(opts) {
  if (opts.tier === 'pro' || opts.purpose === 'migrate' || opts.pro === true) return true
  if (!opts.cloud?.account) return false
  try {
    const account = await opts.cloud.account()
    return account.plan === 'pro'
      || !!account.features?.pathRemap
      || !!account.features?.machineMigration
      || !!account.features?.guardRealtime
  } catch {
    return false
  }
}

function assertOneHeaderLine(plain) {
  if (!Buffer.isBuffer(plain) || plain.length === 0 || plain.indexOf(0x0a) !== plain.length - 1) {
    throw new Error('corrupt Zstandard session log: first frame is not exactly one header line')
  }
}

export function rewriteSessionBytes(buf, nextCwd) {
  if (typeof nextCwd !== 'string' || nextCwd.length === 0 || /[\n\r\0]/.test(nextCwd)) {
    throw new Error('refusing a cwd that is empty or contains a newline')
  }
  if (isZstd(buf)) {
    const info = inspectZstd(buf)
    if (!info.frames.length) throw new Error('no frame')
    const first = info.frames[0]
    const plain = Buffer.from(zstdDecompressSync(buf.subarray(first.start, first.end)))
    assertOneHeaderLine(plain)
    const header = JSON.parse(plain.subarray(0, plain.length - 1).toString('utf8'))
    if (header.cwd === nextCwd) return { buf, changed: false, header }
    header.cwd = nextCwd
    const line = Buffer.from(`${JSON.stringify(header)}\n`)
    assertOneHeaderLine(line)
    const frame = zstdCompressSync(line)
    const back = Buffer.from(zstdDecompressSync(frame))
    if (!back.equals(line)) throw new Error('header frame did not round-trip')
    const next = Buffer.concat([buf.subarray(0, first.start), frame, buf.subarray(first.end)])
    return { buf: next, changed: true, header, restStart: first.start + frame.length }
  }
  const nl = buf.indexOf(0x0a)
  if (nl < 0) throw new Error('empty or header-less session log')
  const header = JSON.parse(buf.subarray(0, nl).toString('utf8'))
  if (header.cwd === nextCwd) return { buf, changed: false, header }
  header.cwd = nextCwd
  const line = Buffer.from(`${JSON.stringify(header)}\n`)
  if (line.indexOf(0x0a) !== line.length - 1) {
    throw new Error('corrupt session log: header is not exactly one line')
  }
  return { buf: Buffer.concat([line, buf.subarray(nl + 1)]), changed: true, header }
}

function relocateExport(mod) {
  if (!mod || typeof mod !== 'object') return null
  return typeof mod.relocateWorkspace === 'function' ? mod.relocateWorkspace : null
}

async function locateOfficialRelocate(opts) {
  if (typeof opts.officialRelocate === 'function') return opts.officialRelocate
  const files = []
  const named = opts.env?.UNDOHAVEN_WORKSPACE_RELOCATE_MODULE
  if (named) files.push(named)
  const roots = []
  if (opts.dshHome) {
    roots.push(opts.dshHome)
    try {
      const profiles = await readdir(join(opts.dshHome, 'profiles'))
      for (const name of profiles) roots.push(join(opts.dshHome, 'profiles', name))
    } catch {
      /* no profiles */
    }
  }
  for (const root of roots) {
    files.push(join(root, 'node_modules', '@deepseek-ai', 'dsh-api-workspace-controller', 'package.json'))
  }
  for (const file of files) {
    try {
      const loaded = await import(pathToFileURL(file).href)
      const fn = relocateExport(loaded)
      if (fn) return fn
    } catch {
      /* try the next host copy */
    }
  }
  for (const name of RELOCATE_PACKAGES) {
    try {
      const fn = relocateExport(await import(name))
      if (fn) return fn
    } catch {
      /* this host build has no relocateWorkspace export */
    }
  }
  return null
}

function artifactOf(buf) {
  let text
  if (isZstd(buf)) {
    const info = inspectZstd(buf)
    if (!info.frames.length) throw new Error('no frame')
    const frames = info.frames.map((frame) => Buffer.from(zstdDecompressSync(buf.subarray(frame.start, frame.end))))
    assertOneHeaderLine(frames[0])
    text = Buffer.concat(frames).toString('utf8')
  } else {
    text = buf.toString('utf8')
  }
  const lines = text.split('\n')
  if (text.endsWith('\n')) lines.pop()
  if (!lines.length) throw new Error('empty or header-less session log')
  const header = JSON.parse(lines[0])
  const events = lines.slice(1).filter((line) => line.length > 0).map((line) => JSON.parse(line))
  return { header, events, inheritedEventCount: 0 }
}

async function verifyFile(abs, located) {
  const buf = await readFile(abs)
  const artifact = artifactOf(buf)
  if (!artifact.header) throw new Error('no header')
  const types = new Set(artifact.events.map((event) => event?.type).filter(Boolean))
  await located.restore(artifact, types)
}

async function rollbackTo(opts, snapshotId, moves) {
  await restoreSnapshot({
    dataDir: opts.dataDir,
    dshHome: opts.dshHome,
    agentsHome: opts.agentsHome,
    dek: opts.dek,
    env: opts.env,
    id: snapshotId,
    scope: 'all',
    includeCredentials: false,
    skipLockCheck: true,
    skipSafety: true,
    skipRemap: true,
    keepExtras: true,
    cloud: null,
  })
  for (const move of moves) {
    if (!move.destDir || move.destDir === move.srcDir) continue
    await rm(move.destDir, { recursive: true, force: true })
    const projectDir = dirname(move.destDir)
    try {
      const left = await readdir(projectDir)
      if (left.length === 0) await rm(projectDir, { recursive: true, force: true })
    } catch {
      /* the project directory is already gone */
    }
  }
}

async function takeSnapshot(opts) {
  if (!opts.dek) {
    throw new HouhuiError('no_keys', '改写路径前要先有本地密钥，才能加密留底。', 'Path remap needs local keys so the snapshot can be encrypted.')
  }
  return createSnapshot({
    dataDir: opts.dataDir,
    dshHome: opts.dshHome,
    agentsHome: opts.agentsHome,
    dek: opts.dek,
    env: opts.env,
    cloud: null,
    includeCredentials: false,
    kind: 'pre-remap',
    tags: ['path-remap', 'before-remap'],
    select: (file) => file.root === 'dsh' && (file.rel.startsWith('sessions/') || file.rel === 'storages/workspace.json'),
  })
}

async function moveSession(abs, dshHome, cwd) {
  const sessionsRoot = join(dshHome, 'sessions')
  const rel = relative(sessionsRoot, abs)
  const parts = rel.split(sep)
  if (parts.length < 3) return { srcDir: dirname(abs), destDir: dirname(abs), destFile: abs, moved: false }
  const sessionSegment = parts[parts.length - 2]
  const filename = parts[parts.length - 1]
  const key = projectKey(cwd)
  const destDir = join(sessionsRoot, key, sessionSegment)
  const srcDir = join(sessionsRoot, ...parts.slice(0, -1))
  const destFile = join(destDir, filename)
  if (srcDir === destDir) return { srcDir, destDir, destFile, moved: false }
  await mkdir(join(sessionsRoot, key), { recursive: true })
  const { rename } = await import('node:fs/promises')
  await rename(srcDir, destDir)
  return { srcDir, destDir, destFile, moved: true }
}

function mapWorkspaceDoc(doc, retargets) {
  if (!doc || typeof doc !== 'object') return { doc, changed: false }
  const next = structuredClone(doc)
  const spaces = next.tables?.workspaces
  let changed = false
  if (spaces && typeof spaces === 'object') {
    for (const record of Object.values(spaces)) {
      if (!record || typeof record !== 'object') continue
      for (const field of ['path', 'cwd', 'directory', 'root']) {
        if (typeof record[field] !== 'string') continue
        const outcome = retargets.get(record[field])
        if (outcome?.changed) {
          record[field] = outcome.path
          changed = true
        }
      }
    }
  }
  return { doc: next, changed }
}

export async function applyPathRemap(opts) {
  if (!(await callerIsPro(opts))) throw proRequired()
  if (!opts.confirmRemap && opts.confirm !== true) {
    throw new HouhuiError('remap_unconfirmed', '改写会话路径需要确认。', 'Rewriting session paths needs confirmation.')
  }
  const mappings = opts.remap || []
  if (!mappings.length) {
    return { status: 'needs_confirmation', remapped: false, rolledBack: false, files: [] }
  }
  if (!opts.skipLockCheck) await assertDshStopped(opts.dshHome, opts.env)
  const view = { platform: opts.platform, caseInsensitive: opts.caseInsensitive }
  const planned = await planPathRemap({ ...opts, remap: mappings })
  const changes = []
  for (const session of planned.sessions) {
    const outcome = await retarget(session.cwd, mappings, view)
    if (!outcome.changed) continue
    changes.push({ ...session, outcome })
  }
  const workspace = await readWorkspace(opts.dshHome)
  const workspaceTargets = new Map()
  const spaces = workspace.doc?.tables?.workspaces
  if (spaces && typeof spaces === 'object') {
    for (const record of Object.values(spaces)) {
      if (!record || typeof record !== 'object') continue
      for (const field of ['path', 'cwd', 'directory', 'root']) {
        if (typeof record[field] !== 'string' || workspaceTargets.has(record[field])) continue
        workspaceTargets.set(record[field], await retarget(record[field], mappings, view))
      }
    }
  }
  const mappedWorkspace = mapWorkspaceDoc(workspace.doc, workspaceTargets)
  if (!changes.length && !mappedWorkspace.changed) {
    return {
      status: 'unchanged',
      remapped: false,
      rolledBack: false,
      files: [],
      missing: planned.missing,
    }
  }
  const official = await locateOfficialRelocate(opts)
  const snapshot = await takeSnapshot(opts)
  const moves = []
  try {
    if (official) {
      const result = await official({
        dshHome: opts.dshHome,
        mappings,
        sessions: changes.map((change) => ({ id: change.id, from: change.cwd, to: change.outcome.path })),
      })
      if (!result || result.ok === false) {
        const error = new Error('official workspace relocate declined')
        error.code = 'official_relocate_failed'
        throw error
      }
    } else {
      for (const change of changes) {
        const original = await readFile(change.abs)
        const rewritten = rewriteSessionBytes(original, change.outcome.path)
        if (!rewritten.changed) continue
        let mode = 0o600
        try {
          mode = (await stat(change.abs)).mode & 0o777
        } catch {
          mode = 0o600
        }
        const moved = await moveSession(change.abs, opts.dshHome, change.outcome.path)
        moves.push(moved)
        await atomicWrite(moved.destFile, rewritten.buf, mode || 0o600)
        if (moved.moved) {
          const projectDir = dirname(moved.srcDir)
          try {
            const left = await readdir(projectDir)
            if (left.length === 0) await rm(projectDir, { recursive: true, force: true })
          } catch {
            /* old project directory already removed */
          }
        }
        change.destFile = moved.destFile
      }
      if (mappedWorkspace.changed && workspace.path) {
        await mkdir(dirname(workspace.path), { recursive: true })
        await atomicWrite(workspace.path, `${JSON.stringify(mappedWorkspace.doc)}\n`)
      }
    }
    const verifyTargets = official
      ? (await listLogs(opts.dshHome))
      : changes.map((change) => change.destFile).filter(Boolean)
    if (verifyTargets.length) {
      const located = await locateOfficialSessionRestore(opts)
      if (!located) {
        const error = new Error('official session restore was not found')
        error.code = 'official_restore_missing'
        throw error
      }
      for (const file of verifyTargets) {
        await verifyFile(file, located)
      }
    }
    return {
      status: official ? 'official' : 'remapped',
      remapped: true,
      rolledBack: false,
      snapshotId: snapshot.id,
      files: changes.map((change) => ({
        id: change.id,
        from: change.cwd,
        to: change.outcome.path,
        destinationMissing: !!change.outcome.destinationMissing,
        file: change.destFile || change.abs,
      })),
      workspace: mappedWorkspace.changed,
      missing: planned.missing.filter((item) => item.reason !== 'remap'),
    }
  } catch (error) {
    try {
      await rollbackTo(opts, snapshot.id, moves)
    } catch (rollbackError) {
      error.rollbackError = rollbackError
    }
    return {
      status: 'rolled_back',
      remapped: false,
      rolledBack: true,
      snapshotId: snapshot.id,
      ok: false,
      code: error.code || 'remap_failed',
      verifyError: error.message,
      files: [],
    }
  }
}

export async function settlePathRemap(opts) {
  const planned = await planPathRemap(opts)
  if (!planned.needed) {
    return { status: 'unchanged', remapped: false, rolledBack: false, paths: [], proposals: [] }
  }
  const pro = await callerIsPro(opts)
  const explicit = opts.remap || []
  const proposals = explicit.length ? explicit : planned.suggestions
  if (!pro) {
    return {
      status: 'pro_required',
      remapped: false,
      rolledBack: false,
      paths: planned.missing,
      proposals,
    }
  }
  if (!opts.confirmRemap || proposals.length === 0) {
    return {
      status: 'needs_confirmation',
      remapped: false,
      rolledBack: false,
      paths: planned.missing,
      proposals,
    }
  }
  return applyPathRemap({ ...opts, remap: explicit.length ? explicit : proposals, confirmRemap: true })
}

/**
 * Published `WorkingDirectoryService.ensure` decision.
 * Source: deepseek-harness `packages/session/working-directory/src/index.ts`
 * (master, blob c3a4be09), read 2026-12-06. Not executed inside a dsh process.
 * Current directory exists → keep it. Current is missing and header cwd exists
 * → recover to header cwd. Both missing → WORKING_DIRECTORY_UNAVAILABLE.
 */
export async function assessWorkingDirectory({ current, original }) {
  if (current && await isDir(current)) return { ok: true, cwd: current, recovered: false, code: null }
  if (original && await isDir(original)) return { ok: true, cwd: original, recovered: true, code: null }
  const message = `working-directory: directory does not exist: ${JSON.stringify(original)}; the current working directory ${JSON.stringify(current)} is also unavailable`
  return { ok: false, cwd: null, recovered: false, code: 'WORKING_DIRECTORY_UNAVAILABLE', message }
}
