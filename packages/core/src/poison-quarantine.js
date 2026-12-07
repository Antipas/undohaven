import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { randomId } from './crypto.js'
import { indexReplay, isContentRiskText, parseProviderError, repeatedFault } from './poison-repair.js'
import { inspectZstd, isZstd } from './session.js'

/**
 * Poison-message quarantine for a session the host can still read.
 *
 * Three shapes from the dsh community: a persisted inbox message with no
 * role/id, a tool-addition system message with no content, and a web tool
 * result the provider's moderation rejects on every replay. Detection is
 * free. The write goes through the existing session-repair snapshot,
 * host restore, and rollback. This file only decides and rewrites bytes.
 *
 * Write-side prevention is the separate plugin
 * github:argszero/dsh-message-shape-guard. This module does not include
 * that plugin's code. A log that is already poisoned still needs quarantine.
 */

export const POISON_LINKS = Object.freeze({
  'missing-role': 'https://github.com/deepseek-ai/deepseek-harness/discussions/15005',
  'tool-addition': 'https://github.com/deepseek-ai/deepseek-harness/discussions/15024',
  'content-risk': 'https://github.com/deepseek-ai/deepseek-harness/discussions/15039',
})

export const WRITE_SIDE_GUARD = Object.freeze({
  install: 'dsh plugin add github:argszero/dsh-message-shape-guard#v0.1.0',
  zh: '以后的写入可以再装 dsh-message-shape-guard（github:argszero/dsh-message-shape-guard#v0.1.0）。它挡的是新的 inbox 调用再漏掉 role/id。UndoHaven 没有拷贝它的代码。已经坏掉的会话还是要靠这次隔离。',
  en: 'Later writes can install dsh-message-shape-guard (github:argszero/dsh-message-shape-guard#v0.1.0). It stops a new inbox call from omitting role/id. UndoHaven does not include its code. A session that is already broken still needs this quarantine.',
})

export const MODEL_VISIBLE_NOTE = Object.freeze({
  zh: '替换工具结果会改变模型看到的内容。原文还在加密快照和旁边的 .corrupt 文件里，没有从那份留底里删掉。',
  en: 'Replacing a tool result changes what the model sees. The original stays in the encrypted snapshot and the .corrupt file beside the log. It was not deleted from that copy.',
})

const PLACEHOLDER = '[UndoHaven] This tool result was replaced after the provider rejected the turn for content risk. The original text is only in the encrypted snapshot and the .corrupt file beside this log. The model sees this note, not the fetched page.'

const ROLE_FOR_TYPE = Object.freeze({
  'user/message': 'user',
  'assistant/message': 'assistant',
  'system/message': 'system',
  'developer/message': 'developer',
  'tool/result': 'tool',
})

const WEB_TOOL = /^(?:web[_-]?fetch|web[_-]?search|webfetch|websearch)$/i
const TOOL_ADDITION_TYPES = new Set(['tool-addition', 'tool/addition', 'tools/added'])

/**
 * Official host reshape, if the loaded session module exports one.
 * Discussion 15024 checked the gateway: a system message with tools and
 * content:"" is accepted, and the same message with no content is not.
 * Shipped hosts in that report do not export a reshape. Empty content is
 * the fallback after this lookup.
 */
export function resolveToolAdditionContent(mod) {
  if (mod && typeof mod === 'object') {
    const bag = mod.default && typeof mod.default === 'object' ? { ...mod.default, ...mod } : mod
    if (typeof bag.reshapeToolAddition === 'function') {
      return { reshape: bag.reshapeToolAddition, toolContent: null, via: 'reshapeToolAddition' }
    }
    if (typeof bag.toolAdditionContent === 'string') {
      return { reshape: null, toolContent: bag.toolAdditionContent, via: 'toolAdditionContent' }
    }
    if (typeof bag.TOOL_ADDITION_CONTENT === 'string') {
      return { reshape: null, toolContent: bag.TOOL_ADDITION_CONTENT, via: 'TOOL_ADDITION_CONTENT' }
    }
  }
  return { reshape: null, toolContent: '', via: 'empty-content' }
}

function hasText(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function carriers(event) {
  const data = event?.data
  if (!data || typeof data !== 'object' || Array.isArray(data)) return []
  const out = []
  if (data.message && typeof data.message === 'object' && !Array.isArray(data.message)) out.push(data.message)
  const typed = ROLE_FOR_TYPE[event.type]
  const dataIsMessage = typed && (
    data.content != null || data.source || hasText(data.role) || hasText(data.id) || data.tools || data.toolsAdded || out.length === 0
  )
  if (dataIsMessage) out.push(data)
  return out
}

function sourceKindOf(event) {
  const candidates = [event?.source, event?.data?.source, event?.data?.message?.source]
  for (const source of candidates) {
    if (typeof source === 'string' && source) return source
    if (source && typeof source === 'object' && typeof source.kind === 'string' && source.kind) return source.kind
  }
  return null
}

export function lacksMessageIdentity(event) {
  if (!ROLE_FOR_TYPE[event?.type]) return false
  const list = carriers(event)
  if (!list.length) return true
  return list.some((obj) => !hasText(obj.role) || !hasText(obj.id))
}

function hasTools(obj) {
  return !!obj && typeof obj === 'object' && (Array.isArray(obj.tools) || Array.isArray(obj.toolsAdded))
}

function missingContent(obj) {
  return !!obj && typeof obj === 'object' && (obj.content === undefined || obj.content === null)
}

export function isContentLessToolAddition(event) {
  if (!event || typeof event !== 'object') return false
  if (TOOL_ADDITION_TYPES.has(event.type) && hasTools(event.data) && missingContent(event.data)) return true
  if (event.type === 'system/message' || event.type === 'developer/message') {
    if (hasTools(event.data) && missingContent(event.data)) return true
    if (hasTools(event.data?.message) && missingContent(event.data.message)) return true
  }
  const blocks = Array.isArray(event.data?.content)
    ? event.data.content
    : (Array.isArray(event.data?.message?.content) ? event.data.message.content : null)
  if (!blocks) return false
  const hasVisibleText = blocks.some((block) => block && (block.type === 'text' || typeof block.text === 'string'))
  if (hasVisibleText) return false
  return blocks.some((block) => block && (block.type === 'tool-addition' || block.type === 'tool_addition') && hasTools(block) && missingContent(block))
}

function namesIn(value, out, depth) {
  if (!value || typeof value !== 'object' || depth > 5) return
  if (typeof value.name === 'string') out.push(value.name)
  if (typeof value.toolName === 'string') out.push(value.toolName)
  if (typeof value.tool_name === 'string') out.push(value.tool_name)
  if (typeof value.tool === 'string') out.push(value.tool)
  if (value.tool && typeof value.tool === 'object') namesIn(value.tool, out, depth + 1)
}

export function isExternalContentTool(event) {
  if (!event || (event.type !== 'tool/result' && event.type !== 'tool/call')) return false
  const names = []
  namesIn(event.data, names, 0)
  namesIn(event.data?.message, names, 0)
  return names.some((name) => WEB_TOOL.test(name))
}

function replayIndex(events, event) {
  const replay = indexReplay(events)
  for (const group of replay) {
    if (group.events.includes(event)) return group.index
  }
  return null
}

function publicHit(event, fields) {
  return {
    code: fields.code,
    seq: typeof event?.seq === 'number' ? event.seq : null,
    type: event?.type || null,
    messageIndex: fields.messageIndex ?? null,
    poisoned: !!fields.poisoned,
    structural: !!fields.structural,
    repairable: !!fields.repairable,
    chars: fields.chars ?? null,
    sourceKind: event ? sourceKindOf(event) : null,
    url: POISON_LINKS[fields.code] || null,
    event,
  }
}

function contentChars(event) {
  let chars = 0
  const walk = (value) => {
    if (typeof value === 'string') chars += value.length
    else if (Array.isArray(value)) value.forEach(walk)
    else if (value && typeof value === 'object') {
      if (typeof value.text === 'string') chars += value.text.length
      if (typeof value.content === 'string') chars += value.content.length
      else if (value.content) walk(value.content)
    }
  }
  walk(event?.data?.message?.content ?? event?.data?.content)
  return chars
}

function pickExternal(events, messageIndex) {
  const matches = events.filter((event) => event?.type === 'tool/result' && isExternalContentTool(event))
  if (!matches.length) return null
  if (messageIndex != null) {
    const replay = indexReplay(events)
    const group = replay[messageIndex]
    const inside = group ? matches.filter((event) => group.events.includes(event)) : []
    if (inside.length) return inside[inside.length - 1]
  }
  return matches[matches.length - 1]
}

/**
 * File-only structural hits, plus content-risk when error text is supplied.
 * Returned objects keep an internal `event` reference for the fixer.
 * Callers that print a finding must drop `event`.
 */
export function sessionPoisonHits(events, opts = {}) {
  const list = Array.isArray(events) ? events : []
  const samples = []
  if (Array.isArray(opts.errors)) samples.push(...opts.errors)
  if (typeof opts.error === 'string') samples.push(opts.error)
  const parsed = samples.map((sample) => parseProviderError(sample))
  const repeat = repeatedFault(samples)
  const last = parsed.at(-1) || null
  const hits = []
  for (const event of list) {
    if (!event || typeof event !== 'object') continue
    if (lacksMessageIdentity(event)) {
      hits.push(publicHit(event, {
        code: 'missing-role',
        messageIndex: replayIndex(list, event),
        poisoned: true,
        structural: true,
        repairable: true,
      }))
    }
    if (isContentLessToolAddition(event)) {
      hits.push(publicHit(event, {
        code: 'tool-addition',
        messageIndex: replayIndex(list, event),
        poisoned: true,
        structural: true,
        repairable: true,
      }))
    }
  }
  const riskError = parsed.some((item) => item.kind === 'content-risk')
  if (riskError) {
    const messageIndex = parsed.filter((item) => item.kind === 'content-risk').map((item) => item.messageIndex).filter((item) => item != null).at(-1) ?? null
    const event = pickExternal(list, messageIndex)
    const poisoned = !!(repeat.poisoned && repeat.sample?.kind === 'content-risk')
    hits.push(publicHit(event, {
      code: 'content-risk',
      messageIndex,
      poisoned,
      structural: false,
      repairable: !!event && poisoned,
      chars: event ? contentChars(event) : null,
    }))
  }
  const roleError = parsed.some((item) => item.kind === 'missing-role')
  const toolError = parsed.some((item) => item.kind === 'tool-addition')
  if (roleError && !hits.some((hit) => hit.code === 'missing-role')) {
    hits.push(publicHit(null, {
      code: 'missing-role',
      messageIndex: last?.messageIndex ?? null,
      poisoned: !!(repeat.poisoned && repeat.sample?.kind === 'missing-role'),
      structural: false,
      repairable: false,
    }))
  }
  if (toolError && !hits.some((hit) => hit.code === 'tool-addition')) {
    const poisoned = !!(repeat.poisoned && repeat.sample?.kind === 'tool-addition')
    hits.push(publicHit(null, {
      code: 'tool-addition',
      messageIndex: last?.messageIndex ?? null,
      poisoned,
      structural: false,
      repairable: false,
    }))
  }
  return {
    hits,
    repeated: repeat,
    classes: [...new Set(hits.map((hit) => hit.code))],
  }
}

export function presentPoisonFinding(hit, meta = {}) {
  return {
    sessionId: meta.sessionId || null,
    rel: meta.rel || null,
    code: hit.code,
    seq: hit.seq,
    type: hit.type,
    messageIndex: hit.messageIndex,
    sourceKind: hit.sourceKind,
    plugin: meta.plugin || null,
    repairable: hit.repairable,
    poisoned: hit.poisoned,
    structural: hit.structural,
    chars: hit.chars,
    url: hit.url,
  }
}

function fillIdentity(event, idFactory) {
  const role = ROLE_FOR_TYPE[event.type] || 'user'
  const list = carriers(event)
  const known = list.map((obj) => obj.id).find((id) => hasText(id)) || null
  const id = known || idFactory()
  let changed = false
  for (const target of list) {
    if (!hasText(target.role)) {
      target.role = role
      changed = true
    }
    if (!hasText(target.id)) {
      target.id = id
      changed = true
    }
  }
  return changed
}

function toolObjects(event) {
  const out = []
  const consider = (obj) => {
    if (hasTools(obj) && missingContent(obj)) out.push(obj)
  }
  if (TOOL_ADDITION_TYPES.has(event.type)) consider(event.data)
  if (event.type === 'system/message' || event.type === 'developer/message') {
    consider(event.data)
    consider(event.data?.message)
  }
  const blocks = Array.isArray(event.data?.content)
    ? event.data.content
    : (Array.isArray(event.data?.message?.content) ? event.data.message.content : null)
  if (blocks && !blocks.some((block) => block && (block.type === 'text' || typeof block.text === 'string'))) {
    for (const block of blocks) {
      if (block && (block.type === 'tool-addition' || block.type === 'tool_addition')) consider(block)
    }
  }
  return out
}

function fillToolContent(obj, shape) {
  if (typeof shape.reshape === 'function') {
    const next = shape.reshape(obj)
    if (next && typeof next === 'object' && next !== obj) Object.assign(obj, next)
  }
  if (obj.content === undefined || obj.content === null) {
    obj.content = typeof shape.toolContent === 'string' ? shape.toolContent : ''
  }
}

function replaceVisible(event) {
  const message = event.data?.message && typeof event.data.message === 'object' ? event.data.message : event.data
  if (!message || typeof message !== 'object') return false
  if (typeof message.content === 'string') {
    message.content = PLACEHOLDER
    return true
  }
  if (Array.isArray(message.content)) {
    let wrote = false
    for (const block of message.content) {
      if (!block || typeof block !== 'object') continue
      if (typeof block.text === 'string') {
        block.text = PLACEHOLDER
        wrote = true
      } else if (typeof block.content === 'string') {
        block.content = PLACEHOLDER
        wrote = true
      }
    }
    if (!wrote) message.content = [{ type: 'text', text: PLACEHOLDER }]
    return true
  }
  message.content = [{ type: 'text', text: PLACEHOLDER }]
  return true
}

/**
 * Copy the log and apply the confirmed fixes. Does not delete events.
 * Content-risk replacement runs only after the same error has repeated,
 * unless `force` is set. The original strings are not copied onto the new events.
 */
export function planPoisonRepair(events, opts = {}) {
  const report = sessionPoisonHits(events, opts)
  const idFactory = typeof opts.idFactory === 'function' ? opts.idFactory : (() => randomId('msg_'))
  const shape = {
    reshape: opts.reshape || null,
    toolContent: typeof opts.toolContent === 'string' ? opts.toolContent : '',
  }
  const next = structuredClone(events)
  const bySeq = new Map(next.map((event) => [event?.seq, event]))
  const actions = []
  const seqs = []
  let modelVisibleChanged = false
  let skippedContentRisk = false
  for (const hit of report.hits) {
    if (!hit.event) continue
    const event = bySeq.get(hit.event.seq) || next.find((item) => item?.type === hit.event.type && item?.seq === hit.event.seq)
    if (!event) continue
    if (hit.code === 'missing-role' && hit.structural) {
      if (fillIdentity(event, idFactory)) {
        actions.push('missing-role')
        seqs.push(hit.seq)
      }
    } else if (hit.code === 'tool-addition' && hit.structural) {
      const targets = toolObjects(event)
      if (targets.length) {
        for (const target of targets) fillToolContent(target, shape)
        actions.push('tool-addition')
        seqs.push(hit.seq)
      }
    } else if (hit.code === 'content-risk') {
      if (!(hit.poisoned || opts.force)) {
        skippedContentRisk = true
        continue
      }
      if (replaceVisible(event)) {
        actions.push('content-risk')
        seqs.push(hit.seq)
        modelVisibleChanged = true
      }
    }
  }
  return {
    events: next,
    actions: [...new Set(actions)],
    seqs,
    modelVisibleChanged,
    skippedContentRisk,
    changed: actions.length > 0,
    report,
  }
}

export function framePoisonSession(header, events, { zstd }) {
  if (!header || typeof header !== 'object' || header.version !== 4) {
    throw new Error('no header')
  }
  const head = { ...header }
  if (typeof head.eventCount === 'number') head.eventCount = events.length
  const headerLine = `${JSON.stringify(head)}\n`
  const eventText = events.length ? `${events.map((event) => JSON.stringify(event)).join('\n')}\n` : ''
  if (!zstd) return Buffer.from(headerLine + eventText)
  const frames = [zstdCompressSync(Buffer.from(headerLine))]
  if (eventText) frames.push(zstdCompressSync(Buffer.from(eventText)))
  return Buffer.concat(frames)
}

function headerLineCount(text) {
  const lines = String(text || '').split('\n').filter((line) => line.trim().length > 0)
  if (lines.length !== 1) return false
  try {
    const row = JSON.parse(lines[0])
    return !!row && row.version === 4 && typeof row.seq !== 'number' && (row.type == null || row.type === 'session')
  } catch {
    return false
  }
}

function frameHasHeader(text) {
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line)
      if (row && row.version === 4 && typeof row.seq !== 'number' && (row.type == null || row.type === 'session')) return true
    } catch {
      return true
    }
  }
  return false
}

/** Exactly one header line in the first frame, and no header in later frames. */
export function v4FramingOk(buf) {
  if (!buf?.length) return false
  if (!isZstd(buf)) {
    const lines = buf.toString('utf8').split('\n').filter((line) => line.trim().length > 0)
    if (!lines.length || !headerLineCount(`${lines[0]}\n`)) return false
    return !frameHasHeader(lines.slice(1).join('\n'))
  }
  const info = inspectZstd(buf)
  if (!info.frames.length || info.truncated) return false
  const first = zstdDecompressSync(buf.subarray(info.frames[0].start, info.frames[0].end)).toString('utf8')
  if (!headerLineCount(first)) return false
  for (let i = 1; i < info.frames.length; i += 1) {
    const frame = info.frames[i]
    const text = zstdDecompressSync(buf.subarray(frame.start, frame.end)).toString('utf8')
    if (frameHasHeader(text)) return false
  }
  return info.frames.length === 1 || info.frames.length >= 2
}
