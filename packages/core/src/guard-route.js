/**
 * One Guard command surface for two session repairs.
 *
 * `guard repair` and `guard repair --session <id>` stay the v4 first aid
 * (surface head and empty turn/end). A repeated 400 is `guard repair 400`,
 * or the same command with `--error` / `--force`.
 *
 * `guard undo` picks the newer journal. `guard undo 400` reads
 * repair-undo.json. `guard undo sessions` reads session-repair-undo.json.
 */

const POISON = new Set(['400', 'poison'])
const SESSIONS = new Set(['sessions', 'v4'])

export function routeGuardRepair({ positionals = [], flags = {} } = {}) {
  const sub = positionals[1]
  const explicit = POISON.has(sub)
  const hasError = typeof flags.error === 'string' || Array.isArray(flags.error)
  const forced = flags.force === true || flags.force === 'true'
  if (explicit || hasError || forced) {
    const fromFlag = typeof flags.session === 'string' ? flags.session : ''
    const fromPos = explicit ? positionals[2] : positionals[1]
    const sessionId = fromFlag || (typeof fromPos === 'string' ? fromPos : '')
    return { kind: 'poison', sessionId: sessionId || undefined }
  }
  return {
    kind: 'sessions',
    sessionId: typeof flags.session === 'string' ? flags.session : undefined,
  }
}

export function routeGuardUndo({ positionals = [], poisonAt = 0, sessionAt = 0 } = {}) {
  const sub = positionals[1]
  if (POISON.has(sub)) return 'poison'
  if (SESSIONS.has(sub)) return 'sessions'
  const poison = Number(poisonAt) || 0
  const sessions = Number(sessionAt) || 0
  if (poison && sessions) return poison >= sessions ? 'poison' : 'sessions'
  if (poison) return 'poison'
  if (sessions) return 'sessions'
  return null
}
