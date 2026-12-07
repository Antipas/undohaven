import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { atomicWrite } from './store.js'

const SECRET_NAME = /^(?:\.env(?:\..*)?|credentials(?:\.(?:json|ya?ml))?|auth\.json|secrets\.json|id_rsa|id_ed25519|.*\.(?:pem|key))$/i

export function isWatchedStorage(rel) {
  const parts = String(rel || '').split('/')
  if (parts.length !== 2 || parts[0] !== 'storages') return false
  const name = parts[1]
  if (!name.endsWith('.json')) return false
  if (SECRET_NAME.test(name)) return false
  return true
}

export async function mergeScheduleDocument(dshHome, saved) {
  const path = join(dshHome, 'storages', 'schedule.json')
  let live = null
  try {
    live = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    live = null
  }
  const savedTasks = saved?.tables?.tasks && typeof saved.tables.tasks === 'object' ? saved.tables.tasks : {}
  let document
  let restored
  if (!live || typeof live !== 'object' || !live.tables || typeof live.tables.tasks !== 'object') {
    document = saved
    restored = Object.keys(savedTasks)
  } else {
    const tasks = { ...live.tables.tasks }
    restored = []
    for (const [id, task] of Object.entries(savedTasks)) {
      tasks[id] = task
      restored.push(id)
    }
    document = { ...live, tables: { ...live.tables, tasks } }
  }
  await mkdir(join(dshHome, 'storages'), { recursive: true })
  await atomicWrite(path, `${JSON.stringify(document)}\n`)
  return { restored, document }
}

export async function mergeSessionListing(dshHome, saved, sessionId) {
  const path = join(dshHome, 'storages', 'workspace.json')
  let live = null
  try {
    live = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return []
  }
  const savedSpaces = saved?.tables?.workspaces
  const liveSpaces = live?.tables?.workspaces
  if (!savedSpaces || !liveSpaces) return []
  const listed = []
  for (const [id, space] of Object.entries(savedSpaces)) {
    const current = liveSpaces[id]
    if (!current || !Array.isArray(space?.sessionIds) || !space.sessionIds.includes(sessionId)) continue
    const ids = Array.isArray(current.sessionIds) ? current.sessionIds.slice() : []
    if (!ids.includes(sessionId)) {
      ids.push(sessionId)
      current.sessionIds = ids
      listed.push(id)
    }
    if (Array.isArray(current.archivedSessionIds)) {
      current.archivedSessionIds = current.archivedSessionIds.filter((item) => item !== sessionId)
    }
  }
  if (listed.length) await atomicWrite(path, `${JSON.stringify(live)}\n`)
  return listed
}

function canonicalWorkspacePath(value) {
  if (typeof value !== 'string' || !value.trim()) return null
  let text = value.replace(/\\/g, '/').replace(/\/+$/, '')
  if (process.platform === 'win32') text = text.toLowerCase()
  return text
}

function ownWorkspace(table, id) {
  if (!table || typeof table !== 'object' || Array.isArray(table)) return null
  if (!Object.prototype.hasOwnProperty.call(table, id)) return null
  const record = table[id]
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null
  return record
}

/** Ids in global.workspaceIds that have no tables.workspaces row. */
export function missingWorkspaceIds(document) {
  const order = document?.global?.workspaceIds
  const table = document?.tables?.workspaces
  if (!Array.isArray(order) || !table || typeof table !== 'object' || Array.isArray(table)) return []
  return order.filter((id) => !ownWorkspace(table, id))
}

/**
 * Drop registry-order ids that do not exist in tables.workspaces.
 * Table rows and sessionIds are left as they are.
 */
export function isolateMissingWorkspaceIds(document) {
  const missing = missingWorkspaceIds(document)
  if (!missing.length) return { changed: false, missing, kept: document?.global?.workspaceIds || [], document }
  const workspaceIds = document.global.workspaceIds.filter((id) => ownWorkspace(document.tables.workspaces, id))
  return {
    changed: true,
    missing,
    kept: workspaceIds,
    document: {
      ...document,
      global: { ...document.global, workspaceIds },
    },
  }
}

/**
 * Keep a session id in the workspace list. Never removes an id.
 * When the id is missing and cwd matches a workspace path, appends it there.
 */
export function retainSessionId(document, sessionId, opts = {}) {
  const table = document?.tables?.workspaces
  if (!table || typeof table !== 'object' || Array.isArray(table) || typeof sessionId !== 'string' || !sessionId) {
    return { changed: false, kept: false }
  }
  for (const space of Object.values(table)) {
    if (!space || typeof space !== 'object') continue
    if (Array.isArray(space.sessionIds) && space.sessionIds.includes(sessionId)) return { changed: false, kept: true }
    if (Array.isArray(space.archivedSessionIds) && space.archivedSessionIds.includes(sessionId)) return { changed: false, kept: true }
  }
  const wanted = canonicalWorkspacePath(opts.cwd)
  let home = null
  if (wanted) {
    home = Object.keys(table).find((id) => canonicalWorkspacePath(ownWorkspace(table, id)?.path) === wanted) || null
  }
  const space = home ? ownWorkspace(table, home) : null
  if (!space) return { changed: false, kept: false }
  const ids = Array.isArray(space.sessionIds) ? space.sessionIds.slice() : []
  ids.push(sessionId)
  space.sessionIds = ids
  return { changed: true, kept: true, workspaceId: home }
}
