import { spawn } from 'node:child_process'
import { chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { padBlob, unpadBlob } from './byo.js'
import { REMOVED_WORKING_DIRECTORY_TOOL, stripWorkingDirectoryToolPackage, stripWorkingDirectoryToolYaml } from './compat.js'
import { b64, fromB64, manifestKey, open, seal } from './crypto.js'
import { HouhuiError } from './errors.js'
import { applyDisabledFlags, collectPluginState } from './plugins.js'
import { atomicWrite } from './store.js'

/**
 * Pre-update plugin list for Guard.
 *
 * The on-disk copy uses the same sealed, padded manifest blob as an
 * encrypted snapshot (`seal` + `manifestKey` + `padBlob`). Names and
 * enabled flags are not written in plaintext.
 *
 * `updatePluginsOneByOne` is the sequential path behind
 * `undohaven plugins update` and `undohaven guard plugins update`.
 * A later `guardPluginChange` (plugin-update.js) can call
 * `snapshotPluginList` once and `reconcilePluginList` after each install
 * without this file spawning `dsh` or importing that module:
 *
 *   const saved = await snapshotPluginList(opts)
 *   await guardPluginChange({ ...opts, plugin, profile })
 *   await reconcilePluginList(opts.dshHome, saved)
 */
export const PLUGIN_LIST_FILE = 'guard-plugin-list.json'

const PLUGIN_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i
const PROFILE_NAME = /^[a-z0-9][a-z0-9_-]*$/i

function proRequired() {
  return new HouhuiError(
    'pro_required',
    '更新前记下插件列表、逐个更新、丢了自动写回，都在现有 Guard 专业版里，没有新的价格。https://undohaven.com/zh/pricing?utm_source=cli',
    'The pre-update plugin list, one-at-a-time updates, and putting a dropped plugin back are Guard on Pro, at the current price. https://undohaven.com/pricing?utm_source=cli',
    { exitCode: 4 },
  )
}

function assertPluginName(name) {
  if (typeof name !== 'string' || !PLUGIN_NAME.test(name) || name.includes('..')) {
    throw new HouhuiError('need_plugin', '插件名不合法。', 'The plugin name is not valid.')
  }
}

function assertProfileName(name) {
  if (typeof name !== 'string' || !PROFILE_NAME.test(name)) {
    throw new HouhuiError('need_profile', 'profile 名不合法。', 'The profile name is not valid.')
  }
}

function removedName(name) {
  return name === REMOVED_WORKING_DIRECTORY_TOOL.packageName || name === REMOVED_WORKING_DIRECTORY_TOOL.id
}

function dedupe(names) {
  const out = []
  for (const name of names || []) {
    if (typeof name !== 'string' || removedName(name) || out.includes(name)) continue
    out.push(name)
  }
  return out
}

function clip(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 200)
}

async function readJson(file) {
  const { readFile } = await import('node:fs/promises')
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

async function readText(file) {
  const { readFile } = await import('node:fs/promises')
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return ''
    throw error
  }
}

function listPath(dataDir) {
  return join(dataDir, PLUGIN_LIST_FILE)
}

export function updateTargets(state, opts = {}) {
  if (opts.profile) assertProfileName(opts.profile)
  const profiles = opts.profile ? [opts.profile] : Object.keys(state?.profiles || {})
  if (opts.profile && !state?.profiles?.[opts.profile]) {
    throw new HouhuiError('need_profile', `没有 profile ${opts.profile}。`, `No profile named ${opts.profile}.`)
  }
  const wanted = Array.isArray(opts.plugins) && opts.plugins.length ? opts.plugins : null
  if (wanted) wanted.forEach(assertPluginName)
  const targets = []
  const seen = new Set()
  for (const profile of profiles) {
    const body = state?.profiles?.[profile]
    if (!body) continue
    const order = dedupe(body.bundles || [])
    if (!order.length) order.push(...dedupe(Object.keys(body.dependencies || {})))
    for (const name of order) {
      if (wanted && !wanted.includes(name)) continue
      const key = `${profile}\0${name}`
      if (seen.has(key)) continue
      seen.add(key)
      const row = (body.rows || []).find((item) => item.id === name || item.name === name) || null
      targets.push({
        profile,
        name,
        spec: body.dependencies?.[name] ?? null,
        disabled: row ? row.disabled === true : false,
      })
    }
  }
  if (wanted) {
    const found = new Set(targets.map((target) => target.name))
    const missing = wanted.filter((name) => !found.has(name))
    if (missing.length) {
      throw new HouhuiError(
        'need_plugin',
        `插件不在更新前的列表里：${missing.join(', ')}`,
        `Not in the pre-update list: ${missing.join(', ')}`,
      )
    }
  }
  return targets
}

/** Names that left dsh.profile.bundles, and rows that became disabled. */
export function pluginLoss(saved, current) {
  const profiles = {}
  let count = 0
  for (const [profile, before] of Object.entries(saved?.profiles || {})) {
    const after = current?.profiles?.[profile] || { dependencies: {}, bundles: [], rows: [] }
    const beforeBundles = dedupe(before.bundles || [])
    const afterBundles = new Set(dedupe(after.bundles || []))
    const missingBundles = beforeBundles.filter((name) => !afterBundles.has(name))
    const beforeRows = new Map((before.rows || []).filter((row) => row?.id && !removedName(row.id)).map((row) => [row.id, row]))
    const afterRows = new Map((after.rows || []).filter((row) => row?.id).map((row) => [row.id, row]))
    const newlyDisabled = []
    const seenIds = new Set()
    const pushDisabled = (id, name, savedFlag) => {
      if (!id || seenIds.has(id) || removedName(id)) return
      seenIds.add(id)
      newlyDisabled.push({ id, name: name || null, saved: savedFlag === true ? true : savedFlag === false ? false : null })
    }
    for (const [id, row] of beforeRows) {
      const now = afterRows.get(id)
      const wasDisabled = row.disabled === true
      const isDisabled = now ? now.disabled === true : false
      if (!wasDisabled && isDisabled) pushDisabled(id, row.name, row.disabled)
    }
    for (const [id, row] of afterRows) {
      if (row.disabled !== true || beforeRows.has(id)) continue
      const name = row.name || id
      const beforeRow = (before.rows || []).find((item) => item.name === name || item.id === name)
      if (beforeRow?.disabled === true) continue
      const wasListed = beforeBundles.includes(name) || beforeBundles.includes(id) || Object.prototype.hasOwnProperty.call(before.dependencies || {}, name)
      if (wasListed || beforeRow) pushDisabled(id, row.name, beforeRow ? beforeRow.disabled : null)
    }
    const repairNames = new Set([
      ...missingBundles,
      ...newlyDisabled.map((row) => row.name || row.id),
    ])
    const missingDeps = [...repairNames].filter((name) => {
      if (!name || removedName(name)) return false
      return before.dependencies?.[name] && !Object.prototype.hasOwnProperty.call(after.dependencies || {}, name)
    })
    profiles[profile] = { missingBundles, newlyDisabled, missingDeps }
    count += missingBundles.length + newlyDisabled.length
  }
  return { profiles, count, lost: count > 0 }
}

export async function snapshotPluginList(opts) {
  if (!opts?.dek) {
    throw new HouhuiError('no_keys', '还没有本地密钥。', 'Local keys are required.')
  }
  const state = opts.state || await collectPluginState(opts.dshHome)
  const body = {
    v: 1,
    kind: 'pre-update',
    capturedAt: state.capturedAt || new Date().toISOString(),
    profiles: state.profiles || {},
  }
  const sealed = padBlob(seal(manifestKey(opts.dek), Buffer.from(JSON.stringify(body))))
  const record = {
    v: 1,
    kind: 'pre-update',
    capturedAt: body.capturedAt,
    encrypted: b64(sealed),
  }
  const file = listPath(opts.dataDir)
  await atomicWrite(file, `${JSON.stringify(record, null, 2)}\n`)
  try {
    await chmod(file, 0o600)
  } catch {
    /* windows */
  }
  return body
}

export async function loadPluginList(dataDir, dek) {
  if (!dek) throw new HouhuiError('no_keys', '还没有本地密钥。', 'Local keys are required.')
  const record = await readJson(listPath(dataDir))
  if (!record?.encrypted) {
    throw new HouhuiError('no_plugin_list', '还没有更新前的插件列表。先运行 undohaven plugins update。', 'There is no pre-update plugin list yet. Run undohaven plugins update first.')
  }
  let plain
  try {
    plain = open(manifestKey(dek), unpadBlob(fromB64(record.encrypted)))
  } catch (error) {
    if (error?.code === 'decrypt_failed' || error?.code === 'bad_seal' || error?.code === 'bad_pad') throw error
    throw new HouhuiError('bad_plugin_list', '更新前的插件列表无法解开。', 'The pre-update plugin list could not be opened.')
  }
  return JSON.parse(plain.toString('utf8'))
}

function bundleList(snapshotBundles, liveBundles, opts, missingBundles) {
  const snap = dedupe(snapshotBundles)
  const live = dedupe(liveBundles)
  if (opts.full) {
    const extras = live.filter((name) => !snap.includes(name))
    return [...snap, ...extras]
  }
  const next = [...live]
  for (const name of missingBundles) {
    if (!next.includes(name)) next.push(name)
  }
  return next
}

/**
 * Put vanished bundle names back and clear a disabled flag that was not
 * disabled in the snapshot. Existing dependency versions stay. A missing
 * spec is written back only for a plugin that was on the list.
 * `full` restores every pre-update bundle, in that order, and every saved
 * enabled/disabled flag. Bundles added after the snapshot stay at the end.
 */
export async function reconcilePluginList(dshHome, saved, opts = {}) {
  const current = opts.current || await collectPluginState(dshHome)
  const loss = pluginLoss(saved, current)
  const restored = []
  for (const [profile, diff] of Object.entries(loss.profiles)) {
    if (opts.profile && profile !== opts.profile) continue
    const before = saved.profiles?.[profile] || { dependencies: {}, bundles: [], rows: [] }
    const damaged = diff.missingBundles.length + diff.newlyDisabled.length + diff.missingDeps.length > 0
    if (!opts.full && !damaged) continue
    const { mkdir, writeFile } = await import('node:fs/promises')
    const dir = join(dshHome, 'profiles', profile)
    await mkdir(dir, { recursive: true })
    const pkgPath = join(dir, 'package.json')
    const pkg = await readJson(pkgPath) || { private: true }
    const liveBundles = Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : []
    const nextBundles = bundleList(before.bundles || [], liveBundles, opts, diff.missingBundles)
    pkg.dsh = pkg.dsh && typeof pkg.dsh === 'object' ? pkg.dsh : {}
    pkg.dsh.profile = pkg.dsh.profile && typeof pkg.dsh.profile === 'object' ? pkg.dsh.profile : {}
    pkg.dsh.profile.bundles = nextBundles
    pkg.dependencies = { ...(pkg.dependencies || {}) }
    const depNames = opts.full
      ? dedupe(before.bundles || []).filter((name) => before.dependencies?.[name] && !Object.prototype.hasOwnProperty.call(pkg.dependencies, name))
      : diff.missingDeps
    const dependencies = []
    for (const name of depNames) {
      if (removedName(name) || !before.dependencies?.[name]) continue
      if (Object.prototype.hasOwnProperty.call(pkg.dependencies, name)) continue
      pkg.dependencies[name] = before.dependencies[name]
      dependencies.push(name)
    }
    stripWorkingDirectoryToolPackage(pkg)
    await writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)
    const rows = []
    if (opts.full) {
      for (const row of before.rows || []) {
        if (!row?.id || removedName(row.id) || removedName(row.name)) continue
        if (typeof row.disabled === 'boolean') rows.push({ id: row.id, name: row.name || null, disabled: row.disabled })
      }
    }
    for (const item of diff.newlyDisabled) {
      if (rows.some((row) => row.id === item.id)) continue
      rows.push({ id: item.id, name: item.name, disabled: false })
    }
    if (rows.length || opts.full) {
      const patchPath = join(dir, 'cordis.patch.yml')
      const patch = stripWorkingDirectoryToolYaml(applyDisabledFlags(await readText(patchPath), rows)).text
      await writeFile(patchPath, patch.endsWith('\n') ? patch : `${patch}\n`)
    }
    restored.push({
      profile,
      bundles: opts.full ? nextBundles.filter((name) => (before.bundles || []).includes(name)) : [...diff.missingBundles],
      enabled: diff.newlyDisabled.map((item) => item.id),
      dependencies,
    })
  }
  return { restored, loss }
}

export async function restorePreUpdateList(opts) {
  if (opts?.tier !== 'pro') throw proRequired()
  const saved = await loadPluginList(opts.dataDir, opts.dek)
  const reconciled = await reconcilePluginList(opts.dshHome, saved, { full: true, profile: opts.profile })
  return { capturedAt: saved.capturedAt, restored: reconciled.restored, loss: reconciled.loss }
}

function normalizeUpdate(value) {
  if (!value || typeof value !== 'object') return { ok: true, code: null, reason: '' }
  const reason = clip(`${value.stderr || ''}\n${value.stdout || ''}\n${value.reason || ''}`)
  const inUse = /bundle-in-use/i.test(reason)
  const failed = value.ok === false || inUse
  return {
    ok: !failed,
    code: inUse ? 'bundle_in_use' : (value.code ?? (failed ? 'update_failed' : null)),
    reason,
  }
}

export function runPluginUpdate(target, opts = {}) {
  if (opts.updateOne) return opts.updateOne(target)
  assertPluginName(target.name)
  assertProfileName(target.profile)
  const command = opts.command || 'dsh'
  const args = ['plugin', '--profile', target.profile, 'update', target.name]
  const spawnImpl = opts.spawn || spawn
  return new Promise((resolve) => {
    let child
    try {
      child = spawnImpl(command, args, {
        cwd: join(opts.dshHome, 'profiles', target.profile),
        env: opts.env || process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
      })
    } catch (error) {
      resolve({ ok: false, code: error.code || 'spawn_error', stderr: error.message })
      return
    }
    if (!child || typeof child.on !== 'function') {
      resolve({ ok: false, code: 'spawn_error', stderr: 'dsh did not start' })
      return
    }
    let stdout = ''
    let stderr = ''
    child.stdout?.on?.('data', (chunk) => { stdout += chunk })
    child.stderr?.on?.('data', (chunk) => { stderr += chunk })
    child.on('error', (error) => {
      resolve({
        ok: false,
        code: error.code === 'ENOENT' ? 'dsh_missing' : (error.code || 'spawn_error'),
        stdout,
        stderr: stderr || error.message,
      })
    })
    child.on('close', (code) => {
      resolve({ ok: code === 0, code, stdout, stderr })
    })
  })
}

/**
 * Snapshot the list, then update one plugin at a time. After each update,
 * any name missing from dsh.profile.bundles or newly disabled is written
 * back. Dependency versions that are still present are left alone.
 */
export async function updatePluginsOneByOne(opts) {
  if (opts?.tier !== 'pro') throw proRequired()
  const state = await collectPluginState(opts.dshHome)
  const targets = updateTargets(state, { profile: opts.profile, plugins: opts.plugins })
  if (!targets.length) {
    return { ok: true, capturedAt: null, targets: [], results: [], restored: [] }
  }
  const saved = await snapshotPluginList({ ...opts, state })
  const results = []
  const restored = []
  for (const target of targets) {
    let update
    try {
      update = normalizeUpdate(await runPluginUpdate(target, opts))
    } catch (error) {
      update = { ok: false, code: error.code || 'update_failed', reason: clip(error.message || String(error)) }
    }
    const reconciled = await reconcilePluginList(opts.dshHome, saved)
    restored.push(...reconciled.restored)
    results.push({
      profile: target.profile,
      name: target.name,
      ok: update.ok,
      code: update.code,
      reason: update.reason,
      restored: reconciled.restored,
    })
  }
  return {
    ok: results.every((item) => item.ok),
    capturedAt: saved.capturedAt,
    targets: targets.map((target) => ({ profile: target.profile, name: target.name })),
    results,
    restored,
  }
}
