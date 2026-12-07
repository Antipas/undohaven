import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { copyFile, mkdir, readdir, readFile, rename, stat } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { HouhuiError } from './errors.js'
import { createSnapshot, restoreSnapshot } from './engine.js'
import { assertDshStopped } from './lock.js'
import { isSessionFile } from './scan.js'
import { inspectZstd, isZstd } from './session.js'
import {
  MODEL_VISIBLE_NOTE,
  WRITE_SIDE_GUARD,
  framePoisonSession,
  planPoisonRepair,
  presentPoisonFinding,
  resolveToolAdditionContent,
  sessionPoisonHits,
  v4FramingOk,
} from './poison-quarantine.js'
import { loadFaultErrors } from './poison-repair.js'
import { atomicWrite } from './store.js'

/**
 * Bad-session first aid inside UndoHaven Pro / Guard.
 *
 * Read-only exam attributes a broken record to the plugin named on it.
 * Repair is two deterministic rules: a surface event that ran ahead of the
 * protected system head, and a turn/end whose reason is null. The original
 * bytes are encrypted into a snapshot and renamed beside the log before any
 * write. The host's restoreReleasedV4Artifact then accepts the file, or the
 * snapshot is written back.
 */

const UNDO_FILE = 'session-repair-undo.json'
const OFFICIAL_NAME = '@deepseek-ai/dsh-session-format-v3-to-v4'
const SURFACE = new Set(['system/message', 'user/message', 'developer/message', 'assistant/message', 'tool/result'])
const SEQ_KEYS = new Set(['startSeq', 'endSeq', 'throughSeq', 'messageSeq', 'sourceEventSeq', 'headerSeq'])
const SEQ_ARRAYS = new Set(['messageSeqs', 'sourceEventSeqs', 'shadowedSeqs'])

export const SESSION_REPAIR_LINKS = Object.freeze({
  unprotected_head: 'https://github.com/deepseek-ai/deepseek-harness/discussions/14760',
  empty_turn_end: 'https://github.com/deepseek-ai/deepseek-harness/discussions/14770',
  empty_tool_call: 'https://github.com/deepseek-ai/deepseek-harness/discussions/14728',
  string_splice: 'https://github.com/deepseek-ai/deepseek-harness/discussions/14770',
  'missing-role': 'https://github.com/deepseek-ai/deepseek-harness/discussions/15005',
  'tool-addition': 'https://github.com/deepseek-ai/deepseek-harness/discussions/15024',
  'content-risk': 'https://github.com/deepseek-ai/deepseek-harness/discussions/15039',
})

function proRequired() {
  return new HouhuiError(
    'pro_required',
    '坏会话急救是 UndoHaven Pro / Guard 里的功能，不是单独的产品。免费版只做只读体检。https://undohaven.com/zh/pricing?utm_source=cli',
    'Session repair is part of UndoHaven Pro / Guard, not a separate product. The free checkup is read-only. https://undohaven.com/pricing?utm_source=cli',
    { exitCode: 4 },
  )
}

export function isV4SessionName(name) {
  return name === 'session.v4.jsonl' || name === 'session.v4.jsonl.zstd'
}

export function eventSourceKind(event) {
  const candidates = [event?.source, event?.data?.source, event?.data?.message?.source]
  for (const source of candidates) {
    if (typeof source === 'string' && source) return source
    if (source && typeof source === 'object' && typeof source.kind === 'string' && source.kind) return source.kind
  }
  return null
}

/** The record names a plugin when source.kind is `plugin:<id>`, not the retired bare `plugin`. */
export function pluginCause(sourceKind, installed = []) {
  if (typeof sourceKind !== 'string' || !sourceKind.startsWith('plugin:')) return null
  const id = sourceKind.slice('plugin:'.length)
  if (!id || id === 'plugin') return null
  const names = (installed || []).filter((name) => typeof name === 'string' && name)
  const hit = names.find((name) => {
    const bare = name.split('/').pop().replace(/^dsh-/, '')
    return id === name || id === bare || id.startsWith(`${bare}-`) || id.startsWith(`${bare}/`) || id.startsWith(`${name}-`)
  })
  return { sourceKind, plugin: hit || id }
}

function surfaceAppend(event) {
  return !!event && SURFACE.has(event.type) && event.surfaceOp === 'append'
}

function emptyTool(event) {
  if (!event || typeof event !== 'object') return false
  const blocks = []
  const content = event.data?.message?.content
  if (Array.isArray(content)) blocks.push(...content)
  if (event.type === 'tool/call' && event.data && typeof event.data === 'object') blocks.push(event.data)
  return blocks.some((block) => {
    if (!block || typeof block !== 'object') return false
    if (block.type !== 'tool-call' && event.type !== 'tool/call') return false
    if (block.type && block.type !== 'tool-call' && event.type !== 'tool/call') return false
    const id = block.id ?? block.toolCallId ?? block.callId
    const name = block.name
    return id == null || id === '' || name == null || name === ''
  })
}

function stringSplice(event) {
  if (event?.type !== 'agent/inbox/spliced') return false
  const inserted = event.data?.inserted
  if (typeof inserted === 'string') return true
  return Array.isArray(inserted) && inserted.some((item) => typeof item === 'string')
}

function finding(fields) {
  const cause = pluginCause(fields.sourceKind, fields.installed)
  return {
    sessionId: fields.sessionId,
    rel: fields.rel,
    code: fields.code,
    seq: typeof fields.event?.seq === 'number' ? fields.event.seq : null,
    type: fields.event?.type || null,
    sourceKind: fields.sourceKind || null,
    plugin: cause?.plugin || null,
    repairable: !!fields.repairable,
    url: SESSION_REPAIR_LINKS[fields.code] || null,
  }
}

export function examEvents(events, meta) {
  const installed = meta.installed || []
  const out = []
  const surface = []
  let protectedHead = false
  let anchor = null
  const racing = []
  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    const sourceKind = eventSourceKind(event)
    if (event.type === 'turn/end' && event.data && event.data.reason === null) {
      out.push(finding({ ...meta, event, sourceKind, installed, code: 'empty_turn_end', repairable: true }))
    }
    if (emptyTool(event)) {
      out.push(finding({ ...meta, event, sourceKind, installed, code: 'empty_tool_call', repairable: false }))
    }
    if (stringSplice(event)) {
      out.push(finding({ ...meta, event, sourceKind, installed, code: 'string_splice', repairable: false }))
    }
    if (!surfaceAppend(event)) continue
    if (event.type === 'system/message' && anchor == null) anchor = event
    if (!protectedHead && event.type !== 'system/message') racing.push(event)
    if (event.type === 'system/message' && surface.length > 0 && !protectedHead) {
      const blamed = racing.find((item) => eventSourceKind(item)?.startsWith('plugin:')) || racing[0] || event
      out.push(finding({
        ...meta,
        event: blamed,
        sourceKind: eventSourceKind(blamed),
        installed,
        code: 'unprotected_head',
        repairable: racing.length > 0 && anchor != null,
      }))
    }
    if (event.type === 'system/message' && surface.length === 0) protectedHead = true
    surface.push(event)
  }
  if (surface.length > 0 && !protectedHead && !out.some((item) => item.code === 'unprotected_head')) {
    const blamed = racing.find((item) => eventSourceKind(item)?.startsWith('plugin:')) || racing[0] || surface[0]
    out.push(finding({
      ...meta,
      event: blamed,
      sourceKind: eventSourceKind(blamed),
      installed,
      code: 'unprotected_head',
      repairable: racing.length > 0 && anchor != null,
    }))
  }
  for (const hit of sessionPoisonHits(events, { errors: meta.errors, error: meta.error }).hits) {
    const row = finding({
      ...meta,
      event: hit.event || { seq: hit.seq, type: hit.type },
      sourceKind: hit.sourceKind,
      installed,
      code: hit.code,
      repairable: hit.repairable,
    })
    row.messageIndex = hit.messageIndex
    row.poisoned = hit.poisoned
    row.structural = hit.structural
    row.chars = hit.chars
    out.push(row)
  }
  return out
}

function groupCauses(findings) {
  const groups = new Map()
  for (const item of findings) {
    if (!item.sourceKind || !item.sourceKind.startsWith('plugin:')) continue
    const key = `${item.sourceKind}\0${item.plugin || ''}`
    const row = groups.get(key) || {
      sourceKind: item.sourceKind,
      plugin: item.plugin,
      sessions: [],
      codes: [],
    }
    if (!row.sessions.includes(item.sessionId)) row.sessions.push(item.sessionId)
    if (!row.codes.includes(item.code)) row.codes.push(item.code)
    groups.set(key, row)
  }
  return [...groups.values()]
}

async function installedNames(opts) {
  if (Array.isArray(opts.plugins)) return opts.plugins
  const { listInstalledPlugins } = await import('./guard.js')
  const rows = await listInstalledPlugins(opts.dshHome)
  return rows.map((row) => row.name)
}

async function walkV4(dir, dshHome, found) {
  let entries = []
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const abs = join(dir, entry.name)
    if (entry.isDirectory()) {
      await walkV4(abs, dshHome, found)
      continue
    }
    if (!entry.isFile() || !isSessionFile(entry.name) || !isV4SessionName(entry.name)) continue
    const rel = relative(dshHome, abs).split(sep).join('/')
    const parts = rel.split('/')
    const sessionId = parts.length >= 2 ? parts[parts.length - 2] : null
    if (!sessionId || !/^[\w.-]{1,128}$/.test(sessionId)) continue
    found.push({ abs, rel, sessionId })
  }
}

export async function listV4Sessions(dshHome) {
  const found = []
  await walkV4(join(dshHome, 'sessions'), dshHome, found)
  found.sort((a, b) => a.rel.localeCompare(b.rel))
  return found
}

function linesOf(text) {
  const ended = text.endsWith('\n')
  const parts = text.split('\n')
  if (ended) parts.pop()
  return { lines: parts, ended }
}

function loadLog(buf) {
  if (!buf.length) return { error: 'empty' }
  if (!isZstd(buf)) {
    const text = buf.toString('utf8')
    return { zstd: false, frames: [{ raw: null, text, ...linesOf(text) }] }
  }
  const info = inspectZstd(buf)
  if (!info.frames.length || info.truncated || info.error) return { error: info.error || 'truncated' }
  const frames = info.frames.map((frame) => {
    const raw = Buffer.from(buf.subarray(frame.start, frame.end))
    let text
    try {
      text = zstdDecompressSync(raw).toString('utf8')
    } catch (error) {
      return { error: error.message }
    }
    return { raw, text, ...linesOf(text) }
  })
  if (frames.some((frame) => frame.error)) return { error: 'frame' }
  return { zstd: true, frames }
}

function parseLine(line) {
  let value
  try {
    value = JSON.parse(line)
  } catch {
    return { role: 'bad', event: null }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { role: 'other', event: null }
  if (value.version === 4 && typeof value.seq !== 'number' && (value.type == null || value.type === 'session')) {
    return { role: 'header', event: value }
  }
  if (typeof value.type === 'string') return { role: 'event', event: value }
  return { role: 'other', event: value }
}

function recordsFrom(loaded) {
  const records = []
  for (let frame = 0; frame < loaded.frames.length; frame += 1) {
    const body = loaded.frames[frame]
    body.lines.forEach((line, index) => {
      const parsed = parseLine(line)
      records.push({
        frame,
        index,
        rawLine: line,
        role: parsed.role,
        event: parsed.event,
        changed: false,
      })
    })
  }
  return records
}

function headerOf(records) {
  return records.find((record) => record.role === 'header')?.event || null
}

function eventsOf(records) {
  return records.filter((record) => record.role === 'event').map((record) => record.event)
}

export async function inspectSessionHome(dshHome, opts = {}) {
  const installed = await installedNames({ ...opts, dshHome })
  const files = await listV4Sessions(dshHome)
  const wanted = opts.sessionId ? files.filter((file) => file.sessionId === opts.sessionId) : files
  const findings = []
  const sessions = []
  for (const file of wanted) {
    let buf
    try {
      buf = await readFile(file.abs)
    } catch {
      continue
    }
    const loaded = loadLog(buf)
    if (loaded.error) {
      findings.push({
        sessionId: file.sessionId,
        rel: file.rel,
        code: 'unreadable',
        seq: null,
        type: null,
        sourceKind: null,
        plugin: null,
        repairable: false,
        url: null,
      })
      sessions.push({ sessionId: file.sessionId, rel: file.rel, findings: 1 })
      continue
    }
    const mine = examEvents(eventsOf(recordsFrom(loaded)), {
      sessionId: file.sessionId,
      rel: file.rel,
      installed,
      errors: opts.errors,
      error: opts.error,
    })
    findings.push(...mine)
    sessions.push({ sessionId: file.sessionId, rel: file.rel, findings: mine.length })
  }
  const affected = new Set(findings.map((item) => item.sessionId))
  return {
    sessions: sessions.length,
    affected: affected.size,
    files: sessions,
    findings,
    byPlugin: groupCauses(findings),
  }
}

function translate(value, map) {
  return typeof value === 'number' && map.has(value) ? map.get(value) : value
}

function rewriteRefs(value, map, depth) {
  if (!value || typeof value !== 'object') return false
  let changed = false
  if (Array.isArray(value)) {
    for (const item of value) if (rewriteRefs(item, map, depth + 1)) changed = true
    return changed
  }
  for (const key of Object.keys(value)) {
    if (key === 'seq' && depth === 0) continue
    const item = value[key]
    if (SEQ_ARRAYS.has(key) && Array.isArray(item)) {
      const next = item.map((entry) => translate(entry, map))
      if (next.some((entry, index) => entry !== item[index])) {
        value[key] = next
        changed = true
      }
      continue
    }
    if (SEQ_KEYS.has(key) && typeof item === 'number') {
      const next = translate(item, map)
      if (next !== item) {
        value[key] = next
        changed = true
      }
      continue
    }
    if (item && typeof item === 'object' && rewriteRefs(item, map, depth + 1)) changed = true
  }
  return changed
}

export function packEventSeqs(records) {
  const seqEvents = records.filter((record) => record.role === 'event')
  const map = new Map()
  seqEvents.forEach((record, index) => {
    const old = record.event.seq
    if (typeof old === 'number') map.set(old, index)
    if (old !== index) {
      record.event.seq = index
      record.changed = true
    }
  })
  for (const record of seqEvents) {
    if (rewriteRefs(record.event, map, 0)) record.changed = true
  }
  return records
}

function planRecords(records) {
  const events = records.filter((record) => record.role === 'event')
  const anchor = events.find((record) => surfaceAppend(record.event) && record.event.type === 'system/message')
  const anchorAt = anchor ? records.indexOf(anchor) : -1
  const racing = []
  if (anchorAt >= 0) {
    for (let i = 0; i < anchorAt; i += 1) {
      if (records[i].role === 'event' && surfaceAppend(records[i].event)) racing.push(i)
    }
  }
  let next = records
  const actions = []
  if (racing.length && anchor) {
    const moving = racing.map((index) => records[index])
    const drop = new Set(racing)
    next = records.filter((_, index) => !drop.has(index))
    const at = next.indexOf(anchor)
    for (const record of moving) record.frame = anchor.frame
    next.splice(at + 1, 0, ...moving)
    actions.push('unprotected_head')
  }
  packEventSeqs(next)
  for (const record of next) {
    if (record.role !== 'event') continue
    if (record.event.type === 'turn/end' && record.event.data && record.event.data.reason === null) {
      record.event.data.reason = { kind: 'interrupted' }
      record.changed = true
      if (!actions.includes('empty_turn_end')) actions.push('empty_turn_end')
    }
  }
  if (!next.some((record) => record.changed) && actions.length === 0) return null
  if (!actions.length) return null
  return { records: next, actions }
}

function encodeFrames(loaded, records) {
  const frames = loaded.frames.map((frame, index) => {
    const group = records.filter((record) => record.frame === index)
    const body = group.map((record) => (record.changed ? JSON.stringify(record.event) : record.rawLine)).join('\n')
    const text = body.length ? `${body}\n` : ''
    if (frame.raw && text === frame.text) return frame.raw
    const bytes = Buffer.from(text)
    return loaded.zstd ? zstdCompressSync(bytes) : bytes
  })
  return loaded.zstd ? Buffer.concat(frames) : frames[0]
}

function artifactOf(records) {
  const header = headerOf(records)
  const events = eventsOf(records)
  return { header, events, inheritedEventCount: 0 }
}

async function readPackageMain(file) {
  const pkg = JSON.parse(await readFile(file, 'utf8'))
  const exp = pkg.exports?.['.']
  const main = (exp && typeof exp === 'object' ? exp.default : exp) || pkg.main || 'lib/index.js'
  return join(file, '..', main)
}

async function importRestore(file) {
  let entry = file
  if (entry.endsWith('package.json')) entry = await readPackageMain(entry)
  const mod = await import(pathToFileURL(entry).href)
  const restore = mod.restoreReleasedV4Artifact
  if (typeof restore !== 'function') return null
  return { restore, via: entry, mod }
}

const PACKAGE_RELS = [
  ['node_modules', '@deepseek-ai', 'dsh-session-format-v3-to-v4', 'package.json'],
  ['node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-session-format-v3-to-v4', 'package.json'],
]

async function officialCandidates(opts) {
  const files = []
  const explicit = opts.officialModule || opts.env?.UNDOHAVEN_SESSION_RESTORE_MODULE
  if (typeof explicit === 'string' && explicit) files.push(explicit)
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
  if (typeof opts.appRoot === 'string' && opts.appRoot) roots.push(opts.appRoot)
  for (const root of roots) {
    for (const rel of PACKAGE_RELS) files.push(join(root, ...rel))
  }
  return files
}

export async function locateOfficialSessionRestore(opts = {}) {
  if (typeof opts.officialRestore === 'function') {
    return { restore: opts.officialRestore, via: 'option', mod: opts.officialExports || null }
  }
  for (const file of await officialCandidates(opts)) {
    try {
      const loaded = await importRestore(file)
      if (loaded) return loaded
    } catch {
      /* try the next host copy */
    }
  }
  try {
    const mod = await import(OFFICIAL_NAME)
    if (typeof mod.restoreReleasedV4Artifact === 'function') {
      return { restore: mod.restoreReleasedV4Artifact, via: OFFICIAL_NAME, mod }
    }
  } catch {
    /* the host package is not installed next to this tool */
  }
  return null
}

async function verifyBuf(buf, located) {
  const loaded = loadLog(buf)
  if (loaded.error) throw new Error(loaded.error)
  const artifact = artifactOf(recordsFrom(loaded))
  if (!artifact.header) throw new Error('no header')
  const types = new Set(artifact.events.map((event) => event.type))
  await located.restore(artifact, types)
}

function stampOf(now) {
  return new Date(now).toISOString().replace(/[:.]/g, '-')
}

async function rollbackSessions(opts, snapshotId, sessionIds, files) {
  const failed = []
  for (const sessionId of sessionIds) {
    try {
      await restoreSnapshot({
        dataDir: opts.dataDir,
        dshHome: opts.dshHome,
        agentsHome: opts.agentsHome,
        dek: opts.dek,
        env: opts.env,
        id: snapshotId,
        scope: 'session',
        session: sessionId,
        includeCredentials: false,
        skipLockCheck: true,
        skipSafety: true,
        cloud: null,
      })
    } catch (error) {
      failed.push(error)
    }
  }
  if (failed.length) {
    for (const file of files) {
      if (!file.corrupt) continue
      try {
        await copyFile(file.corrupt, file.abs)
      } catch {
        /* the encrypted snapshot is still the copy of record */
      }
    }
  }
}

async function readUndo(dataDir) {
  try {
    const parsed = JSON.parse(await readFile(join(dataDir, UNDO_FILE), 'utf8'))
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.repairs)) return { repairs: [] }
    return parsed
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return { repairs: [] }
  }
}

export async function repairBrokenSessions(opts) {
  if (opts.tier !== 'pro') throw proRequired()
  const installed = await installedNames(opts)
  const files = await listV4Sessions(opts.dshHome)
  const wanted = opts.sessionId ? files.filter((file) => file.sessionId === opts.sessionId) : files
  if (opts.sessionId && !wanted.length) {
    throw new HouhuiError('no_session', '没有找到这个会话的日志', `No session log for ${opts.sessionId}`)
  }
  const plans = []
  const findings = []
  for (const file of wanted) {
    const buf = await readFile(file.abs)
    const loaded = loadLog(buf)
    if (loaded.error) {
      findings.push({ sessionId: file.sessionId, rel: file.rel, code: 'unreadable', repairable: false, plugin: null, sourceKind: null, seq: null, type: null, url: null })
      continue
    }
    const records = recordsFrom(loaded)
    const mine = examEvents(eventsOf(records), { sessionId: file.sessionId, rel: file.rel, installed })
    findings.push(...mine)
    const plan = planRecords(records)
    if (!plan) continue
    plans.push({ ...file, loaded, plan, original: buf })
  }
  if (!plans.length) {
    return {
      ok: true,
      repaired: false,
      rolledBack: false,
      tier: 'pro',
      snapshotId: null,
      verified: null,
      verifyError: null,
      files: [],
      findings,
      byPlugin: groupCauses(findings),
    }
  }
  return commitSessionEdits(opts, plans, {
    findings,
    byPlugin: groupCauses(findings),
    journalKind: 'sessions',
    undoCommand: 'undohaven guard undo',
  })
}

export async function commitSessionEdits(opts, plans, extra = {}) {
  const findings = extra.findings || []
  const byPlugin = extra.byPlugin || groupCauses(findings)
  if (!plans.length) {
    return {
      ok: true,
      repaired: false,
      rolledBack: false,
      tier: 'pro',
      snapshotId: null,
      verified: null,
      verifyError: null,
      files: [],
      findings,
      byPlugin,
    }
  }
  if (!opts.dek) {
    throw new HouhuiError('no_keys', '修复前要先有本地密钥，才能加密留底。', 'Repair needs local keys so the snapshot can be encrypted.')
  }
  if (!opts.skipLockCheck) await assertDshStopped(opts.dshHome, opts.env || process.env)
  const ids = new Set(plans.map((file) => file.sessionId))
  const snapshot = await createSnapshot({
    dataDir: opts.dataDir,
    dshHome: opts.dshHome,
    agentsHome: opts.agentsHome,
    dek: opts.dek,
    env: opts.env,
    cloud: null,
    includeCredentials: false,
    kind: 'pre-repair',
    tags: extra.tags || ['guard', 'session-repair', 'pre-repair'],
    select: (file) => file.root === 'dsh' && file.rel.startsWith('sessions/') && file.rel.split('/').some((part) => ids.has(part)),
  })
  if (!snapshot?.id) throw new HouhuiError('snapshot_failed', '修复前的加密快照没有写成。', 'The pre-repair encrypted snapshot was not written.')
  const stamp = stampOf(opts.now || Date.now())
  const committed = []
  try {
    for (const file of plans) {
      const bytes = Buffer.isBuffer(file.bytes) ? file.bytes : encodeFrames(file.loaded, file.plan.records)
      const corrupt = `${file.abs}.corrupt-${stamp}`
      let mode = 0o600
      try {
        mode = (await stat(file.abs)).mode & 0o777
      } catch {
        mode = 0o600
      }
      await rename(file.abs, corrupt)
      try {
        await mkdir(join(file.abs, '..'), { recursive: true })
        await atomicWrite(file.abs, bytes, mode || 0o600)
      } catch (error) {
        await rename(corrupt, file.abs).catch(() => {})
        throw error
      }
      committed.push({ ...file, corrupt, bytes })
    }
    const located = extra.located || await locateOfficialSessionRestore(opts)
    if (!located) {
      const error = new Error('official session restore was not found')
      error.code = 'official_restore_missing'
      throw error
    }
    for (const file of committed) {
      await verifyBuf(file.bytes, located)
    }
    const journal = await readUndo(opts.dataDir)
    journal.repairs.push({
      snapshotId: snapshot.id,
      at: new Date(opts.now || Date.now()).toISOString(),
      sessionIds: [...ids],
      kind: extra.journalKind || 'sessions',
      files: committed.map((file) => ({ rel: file.rel, corrupt: file.corrupt, actions: file.plan.actions })),
      undone: false,
    })
    await atomicWrite(join(opts.dataDir, UNDO_FILE), JSON.stringify(journal))
    return {
      ok: true,
      repaired: true,
      rolledBack: false,
      tier: 'pro',
      snapshotId: snapshot.id,
      verified: located.via,
      verifyError: null,
      files: committed.map((file) => ({
        rel: file.rel,
        sessionId: file.sessionId,
        corrupt: file.corrupt,
        actions: file.plan.actions,
      })),
      findings,
      byPlugin,
      undoCommand: extra.undoCommand || 'undohaven guard undo',
    }
  } catch (error) {
    await rollbackSessions(opts, snapshot.id, [...ids], committed)
    return {
      ok: false,
      repaired: false,
      rolledBack: true,
      tier: 'pro',
      snapshotId: snapshot.id,
      verified: null,
      verifyError: String(error.message || error).slice(0, 300),
      code: error.code || 'verify_failed',
      files: committed.map((file) => ({
        rel: file.rel,
        sessionId: file.sessionId,
        corrupt: file.corrupt,
        actions: file.plan.actions,
      })),
      findings,
      byPlugin,
    }
  }
}

function poisonPreview(file, hits) {
  return hits.map((hit) => {
    const cause = hit.sourceKind ? pluginCause(hit.sourceKind, []) : null
    return presentPoisonFinding(hit, {
      sessionId: file.sessionId,
      rel: file.rel,
      plugin: cause?.plugin || null,
    })
  })
}

/**
 * Pro quarantine. Free callers get the diagnosis from `inspectSessionHome`.
 * Nothing is written until `confirm` is set. The snapshot, host restore,
 * and one-step rollback are `commitSessionEdits`.
 */
export async function quarantinePoisonSessions(opts) {
  if (opts.tier !== 'pro') throw proRequired()
  if (!opts.sessionId) {
    throw new HouhuiError('need_session', '用法：undohaven guard repair quarantine --session <id> --yes', 'Usage: undohaven guard repair quarantine --session <id> --yes')
  }
  const files = (await listV4Sessions(opts.dshHome)).filter((file) => file.sessionId === opts.sessionId)
  if (!files.length) {
    throw new HouhuiError('no_session', '没有找到这个会话的日志', `No session log for ${opts.sessionId}`)
  }
  const samples = Array.isArray(opts.errors) ? opts.errors.map(String) : await loadFaultErrors(opts.dataDir, opts.sessionId)
  const located = await locateOfficialSessionRestore(opts)
  const shape = resolveToolAdditionContent(located?.mod)
  const plans = []
  const findings = []
  let modelVisibleChanged = false
  let skippedContentRisk = false
  let needsRepeat = false
  for (const file of files) {
    const buf = await readFile(file.abs)
    const loaded = loadLog(buf)
    if (loaded.error) {
      findings.push({ sessionId: file.sessionId, rel: file.rel, code: 'unreadable', repairable: false, seq: null, type: null, url: null, sourceKind: null, plugin: null })
      continue
    }
    const records = recordsFrom(loaded)
    if (records.some((record) => record.role === 'bad')) {
      findings.push({ sessionId: file.sessionId, rel: file.rel, code: 'unreadable', repairable: false, seq: null, type: null, url: null, sourceKind: null, plugin: null })
      continue
    }
    const header = headerOf(records)
    const events = eventsOf(records)
    const previewHits = sessionPoisonHits(events, { errors: samples }).hits
    findings.push(...poisonPreview(file, previewHits))
    if (!header) {
      findings.push({ sessionId: file.sessionId, rel: file.rel, code: 'no_header', repairable: false, seq: null, type: null, url: null, sourceKind: null, plugin: null })
      continue
    }
    const plan = planPoisonRepair(events, {
      errors: samples,
      force: opts.force === true || opts.force === 'true',
      idFactory: opts.idFactory,
      reshape: shape.reshape,
      toolContent: shape.toolContent,
    })
    if (plan.skippedContentRisk) {
      skippedContentRisk = true
      needsRepeat = true
    }
    if (!plan.changed) continue
    const packed = plan.events.map((event) => ({ role: 'event', event, changed: false }))
    packEventSeqs(packed)
    const bytes = framePoisonSession(header, plan.events, { zstd: !!loaded.zstd })
    if (!v4FramingOk(bytes)) {
      throw new HouhuiError('bad_framing', '写回的会话帧不合格，没有改文件。', 'The rewritten session framing was rejected before any file was changed.')
    }
    if (plan.modelVisibleChanged) modelVisibleChanged = true
    plans.push({
      ...file,
      loaded,
      bytes,
      plan: { actions: plan.actions, records: packed },
    })
  }
  const classes = [...new Set(findings.map((item) => item.code).filter((code) => code === 'missing-role' || code === 'tool-addition' || code === 'content-risk'))]
  const base = {
    sessionId: opts.sessionId,
    findings,
    classes,
    toolAdditionVia: shape.via,
    modelVisibleChanged,
    modelNote: modelVisibleChanged || findings.some((item) => item.code === 'content-risk') ? MODEL_VISIBLE_NOTE : null,
    writeSideGuard: classes.includes('missing-role') ? WRITE_SIDE_GUARD : null,
    needsRepeat,
  }
  if (!opts.confirm) {
    return {
      ...base,
      ok: true,
      repaired: false,
      rolledBack: false,
      needsConfirm: plans.length > 0,
      tier: 'pro',
      snapshotId: null,
      verified: null,
      code: plans.length ? null : (needsRepeat ? 'not_repeated' : 'nothing_to_repair'),
      files: [],
    }
  }
  if (!plans.length) {
    return {
      ...base,
      ok: !needsRepeat,
      repaired: false,
      rolledBack: false,
      needsConfirm: false,
      tier: 'pro',
      snapshotId: null,
      verified: null,
      code: needsRepeat ? 'not_repeated' : 'nothing_to_repair',
      files: [],
    }
  }
  const committed = await commitSessionEdits(opts, plans, {
    findings,
    journalKind: 'quarantine',
    tags: ['guard', 'session-repair', 'poison-quarantine', 'pre-repair'],
    undoCommand: 'undohaven guard undo quarantine',
    located,
  })
  let suspects = []
  if (committed.repaired) {
    const { suspectInboxPlugins } = await import('./guard.js')
    suspects = await suspectInboxPlugins(opts.dshHome)
  }
  return { ...base, ...committed, needsConfirm: false, suspects }
}

export async function undoBrokenSessionRepair(opts) {
  if (opts.tier !== 'pro') throw proRequired()
  if (!opts.dek) {
    throw new HouhuiError('no_keys', '撤销要先解开本地密钥。', 'Undo needs the local keys.')
  }
  const journal = await readUndo(opts.dataDir)
  const pending = [...journal.repairs].reverse().find((item) => {
    if (!item || item.undone === true || !item.snapshotId) return false
    if (opts.kind === 'quarantine') return item.kind === 'quarantine'
    return item.kind !== 'quarantine'
  })
  if (!pending) {
    throw new HouhuiError('nothing_to_undo', '没有可撤销的会话修复。', 'There is no session repair to undo.')
  }
  if (!opts.skipLockCheck) await assertDshStopped(opts.dshHome, opts.env || process.env)
  await rollbackSessions(opts, pending.snapshotId, pending.sessionIds || [], [])
  pending.undone = true
  pending.undoneAt = new Date().toISOString()
  await atomicWrite(join(opts.dataDir, UNDO_FILE), JSON.stringify(journal))
  return {
    ok: true,
    snapshotId: pending.snapshotId,
    sessionIds: pending.sessionIds || [],
    zh: '已用修复前的加密快照把会话写回去。旁边的 .corrupt 文件仍留着原字节。',
    en: 'Wrote the session back from the encrypted pre-repair snapshot. The .corrupt file beside it still has the original bytes.',
  }
}
