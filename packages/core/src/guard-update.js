import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { atomicWrite } from './store.js'
import { listV4Sessions, loadSessionDocument } from './session-repair.js'

/**
 * Guard's own update restarts dsh and cuts off every running turn.
 * Wait until the flushed logs show no open turn, record whatever is still
 * running, and after the restart prompt or hand those turns to `send`.
 * A turn that was cut off again after each of the last three resumes is left
 * alone so a session that keeps killing the host does not loop.
 * https://github.com/deepseek-ai/deepseek-harness/discussions/14835
 */

const JOURNAL = 'guard-update-inflight.json'
const LOOP_LIMIT = 3

const ROOT_NOTICE = 'The host restarted while this turn was still running. A tool call that was in flight may have finished, failed, or not run. Check what it did before running it again.'

function childNotice(sessionId, parentSession) {
  const parent = parentSession ? ` (${parentSession})` : ''
  return `The host restarted and cut off child session ${sessionId}. Continue that child from this parent${parent}, and do not hand it the same task a second time. A tool call that was in flight may have finished, failed, or not run. Check what it did before running it again.`
}

function classifyEnd(event) {
  const reason = event?.data?.reason
  if (!reason || typeof reason !== 'object') return 'finished'
  if (reason.kind === 'interrupted') return 'cut'
  if (reason.kind === 'aborted') {
    const cause = reason.reason
    const kind = typeof cause === 'string' ? cause : cause?.kind || cause?.cause
    if (kind === 'disposed') return 'cut'
    return 'stopped'
  }
  return 'finished'
}

export function fateOfEvents(events) {
  let open = null
  let end = null
  for (const event of events || []) {
    if (!event || typeof event !== 'object') continue
    if (event.type === 'turn/start') {
      open = event
      end = null
    } else if (event.type === 'turn/end' && open) {
      end = event
      open = null
    }
  }
  if (open) return 'open'
  if (!end) return 'idle'
  return classifyEnd(end)
}

function trailingOpenTurn(events) {
  let open = null
  for (const event of events || []) {
    if (!event || typeof event !== 'object') continue
    if (event.type === 'turn/start') open = event
    else if (event.type === 'turn/end') open = null
  }
  if (!open) return null
  return {
    turn: typeof open.data?.turn === 'number' ? open.data.turn : null,
    seq: typeof open.seq === 'number' ? open.seq : null,
  }
}

async function readJournal(dataDir) {
  try {
    const parsed = JSON.parse(await readFile(join(dataDir, JOURNAL), 'utf8'))
    if (!parsed || typeof parsed !== 'object') return { attempts: {}, turns: [], consumed: true }
    if (!parsed.attempts || typeof parsed.attempts !== 'object') parsed.attempts = {}
    if (!Array.isArray(parsed.turns)) parsed.turns = []
    return parsed
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return { attempts: {}, turns: [], consumed: true }
  }
}

async function sessionDoc(dshHome, sessionId) {
  const files = await listV4Sessions(dshHome)
  const file = files.find((item) => item.sessionId === sessionId)
  if (!file) return null
  const doc = await loadSessionDocument(file.abs)
  if (doc.error) return null
  return doc
}

export async function listInFlightTurns(dshHome) {
  const files = await listV4Sessions(dshHome)
  const turns = []
  for (const file of files) {
    const doc = await loadSessionDocument(file.abs)
    if (doc.error) continue
    const open = trailingOpenTurn(doc.events)
    if (!open) continue
    const header = doc.header || {}
    const parent = typeof header.parentSession === 'string'
      ? header.parentSession
      : (typeof header.parentSessionId === 'string' ? header.parentSessionId : null)
    turns.push({
      sessionId: file.sessionId,
      turn: open.turn,
      seq: open.seq,
      delegationDepth: typeof header.delegationDepth === 'number' ? header.delegationDepth : 0,
      parentSession: parent,
    })
  }
  return turns
}

export async function prepareGuardUpdate(opts) {
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? Math.max(0, opts.timeoutMs) : 0
  const intervalMs = Number.isFinite(opts.intervalMs) ? Math.max(1, opts.intervalMs) : 200
  const sleep = typeof opts.sleep === 'function'
    ? opts.sleep
    : (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const started = Date.now()
  let turns = await listInFlightTurns(opts.dshHome)
  while (turns.length && Date.now() - started < timeoutMs) {
    const left = timeoutMs - (Date.now() - started)
    await sleep(Math.min(intervalMs, Math.max(1, left)))
    turns = await listInFlightTurns(opts.dshHome)
  }
  const previous = await readJournal(opts.dataDir)
  const attempts = {}
  for (const [id, count] of Object.entries(previous.attempts || {})) {
    if (!Number.isFinite(count) || count <= 0) continue
    const doc = await sessionDoc(opts.dshHome, id)
    const fate = doc ? fateOfEvents(doc.events) : 'idle'
    if (fate === 'open' || fate === 'cut') attempts[id] = count
  }
  const journal = {
    at: new Date(opts.now || Date.now()).toISOString(),
    idle: turns.length === 0,
    waitedMs: Date.now() - started,
    turns,
    attempts,
    consumed: false,
  }
  await mkdir(opts.dataDir, { recursive: true })
  await atomicWrite(join(opts.dataDir, JOURNAL), JSON.stringify(journal))
  return journal
}

export async function resumeAfterGuardUpdate(opts) {
  const journal = await readJournal(opts.dataDir)
  if (!journal.at || journal.consumed) {
    return { prompts: [], resumed: [], skipped: [], attempts: journal.attempts || {}, idle: true }
  }
  const prompts = []
  const resumed = []
  const skipped = []
  const attempts = { ...(journal.attempts || {}) }
  for (const turn of journal.turns || []) {
    const id = turn.sessionId
    if (!id) continue
    const count = attempts[id] || 0
    if (count >= LOOP_LIMIT) {
      skipped.push({ sessionId: id, reason: 'loop' })
      continue
    }
    const doc = await sessionDoc(opts.dshHome, id)
    const fate = doc ? fateOfEvents(doc.events) : 'missing'
    if (fate !== 'open' && fate !== 'cut') continue
    const child = (turn.delegationDepth || 0) > 0 || !!turn.parentSession
    const prompt = child ? childNotice(id, turn.parentSession) : ROOT_NOTICE
    const item = {
      sessionId: id,
      turn: turn.turn ?? null,
      seq: turn.seq ?? null,
      parentSession: turn.parentSession || null,
      child,
      prompt,
      fate,
    }
    prompts.push(item)
    attempts[id] = count + 1
    if (typeof opts.send === 'function') {
      await opts.send(item)
      resumed.push({ sessionId: id, turn: item.turn })
    }
  }
  journal.consumed = true
  journal.attempts = attempts
  journal.prompts = prompts.map((item) => ({
    sessionId: item.sessionId,
    turn: item.turn,
    child: item.child,
    prompt: item.prompt,
    fate: item.fate,
  }))
  await atomicWrite(join(opts.dataDir, JOURNAL), JSON.stringify(journal))
  return { prompts, resumed, skipped, attempts, idle: prompts.length === 0 }
}
