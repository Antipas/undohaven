import { parseProviderError } from './poison-repair.js'

/**
 * One Guard command surface for the session repairs.
 *
 * `guard repair` and `guard repair --session <id>` stay the v4 first aid
 * (surface head and empty turn/end). A repeated 400 is `guard repair 400`,
 * or the same command with `--error` / `--force`.
 *
 * Poison quarantine is `guard repair quarantine`. An error that is a
 * missing role, a content-less tool addition, or a moderation rejection
 * also routes there.
 *
 * `guard undo` picks the newer journal. `guard undo 400` reads
 * repair-undo.json. `guard undo sessions` reads session-repair-undo.json.
 * `guard undo quarantine` rolls back the poison quarantine snapshot.
 */

const POISON = new Set(['400', 'poison'])
const SESSIONS = new Set(['sessions', 'v4'])
const QUARANTINE = new Set(['quarantine'])
const QUARANTINE_KIND = new Set(['missing-role', 'tool-addition', 'content-risk'])

function sessionOf(flags, positionals, explicit) {
  const fromFlag = typeof flags.session === 'string' ? flags.session : ''
  const fromPos = explicit ? positionals[2] : positionals[1]
  const sessionId = fromFlag || (typeof fromPos === 'string' && !fromPos.startsWith('-') ? fromPos : '')
  return sessionId || undefined
}

function errorTexts(flags) {
  if (typeof flags.error === 'string') return [flags.error]
  if (Array.isArray(flags.error)) return flags.error.filter((item) => typeof item === 'string')
  return []
}

export function routeGuardRepair({ positionals = [], flags = {} } = {}) {
  const sub = positionals[1]
  if (QUARANTINE.has(sub)) {
    return { kind: 'quarantine', sessionId: sessionOf(flags, positionals, true) }
  }
  const texts = errorTexts(flags)
  if (texts.some((text) => QUARANTINE_KIND.has(parseProviderError(text).kind))) {
    return { kind: 'quarantine', sessionId: sessionOf(flags, positionals, POISON.has(sub)) }
  }
  const explicit = POISON.has(sub)
  const hasError = texts.length > 0
  const forced = flags.force === true || flags.force === 'true'
  if (explicit || hasError || forced) {
    return { kind: 'poison', sessionId: sessionOf(flags, positionals, explicit) }
  }
  return {
    kind: 'sessions',
    sessionId: typeof flags.session === 'string' ? flags.session : undefined,
  }
}

export function routeGuardUndo({ positionals = [], poisonAt = 0, sessionAt = 0, quarantineAt = 0 } = {}) {
  const sub = positionals[1]
  if (POISON.has(sub)) return 'poison'
  if (QUARANTINE.has(sub)) return 'quarantine'
  if (SESSIONS.has(sub)) return 'sessions'
  const ranked = [
    ['poison', Number(poisonAt) || 0],
    ['sessions', Number(sessionAt) || 0],
    ['quarantine', Number(quarantineAt) || 0],
  ].filter(([, at]) => at > 0).sort((a, b) => b[1] - a[1])
  return ranked[0]?.[0] || null
}
