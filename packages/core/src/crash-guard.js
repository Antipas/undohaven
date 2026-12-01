import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { HouhuiError } from './errors.js'
import { disableBlocked, listInstalledPlugins, readBaseline, rollbackGuard } from './guard.js'

/**
 * Next-launch attribution for a desktop host that died on an unhandled rejection.
 *
 * Verified from deepseek-harness (read from source, not from a live install):
 * - `installFailLoud` in `packages/boot/app-boot/src/index.ts` writes one
 *   `util.inspect` line to stderr and exits 1. It does not write a file.
 *   A `dsh web` process therefore leaves no crash log on disk.
 * - The desktop shell retains the host child's last 64 KiB of stderr. On a
 *   non-zero exit it fails with `dsh desktop host exited with <code>: <stderr>`
 *   (`apps/desktop/src/host-process.ts`) and `reportFatal(..., 'host')` writes
 *   `crash-<UTC>-host.log` (`apps/desktop/src/crash-report.ts`, `main.ts`).
 * - `app.setAppLogsPath()` with no path uses Electron's default.
 *   macOS: `~/Library/Logs/<CFBundleName>`. electron-builder `productName` is
 *   `DeepSeek Harness`, and `apps/desktop/docs/diagnostics/README.md` names
 *   `~/Library/Logs/DeepSeek Harness`. That directory is verified.
 *   Windows and Linux: `<userData>/logs`. Electron sets `app.name` from
 *   package.json `productName`, otherwise `name`. `apps/desktop/package.json`
 *   is `@deepseek-ai/dsh-desktop` and has no `productName` field (`productName`
 *   is only an electron-builder setting). Those `userData/logs` folders are
 *   derived from that and were not confirmed on a live Windows or Linux
 *   install. A product-name-shaped folder is also checked, in case a packaged
 *   manifest gains `productName`.
 * - The desktop app does not call Electron `crashReporter`. Crashpad minidumps
 *   are not a source for this JavaScript rejection.
 */

export const CRASH_WINDOW_MS = 24 * 60 * 60 * 1000
export const CRASH_REPEAT = 2
export const DESKTOP_PRODUCT_NAME = 'DeepSeek Harness'
export const DESKTOP_PACKAGE_DIR = ['@deepseek-ai', 'dsh-desktop']

/** Same grammar as `CRASH_REPORT_NAME` in apps/desktop/src/crash-report.ts. */
export const CRASH_REPORT_NAME = /^crash-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-(?:host|web-boot|renderer|main)\.log$/u

const SELF_PACKAGES = new Set([
  'dsh-undohaven',
  'undohaven',
  'undohaven-core',
  'dsh-log-gate',
  'pi-undohaven',
  'opencode-undohaven',
])

const MAX_REPORT_BYTES = 512 * 1024
const MAX_EVENTS = 80
const MAX_SEEN = 100

function historyPath(dataDir) {
  return join(dataDir, 'guard-crashes.json')
}

export function crashProRequired() {
  return new HouhuiError(
    'pro_required',
    '插件崩溃归因是专业版功能。免费版仍有基线扫描和每周名单。https://undohaven.com/zh/pricing?utm_source=cli',
    'Plugin crash attribution is a Pro feature. Free still has the baseline scan and the weekly blocklist. https://undohaven.com/pricing?utm_source=cli',
    { exitCode: 4 },
  )
}

export function isOfficialPackage(name) {
  if (!name) return false
  if (name === 'dsh' || name === 'electron' || name === 'electron-updater') return true
  return name.startsWith('@deepseek-ai/')
}

export function isSelfPackage(name) {
  return SELF_PACKAGES.has(name)
}

/**
 * Candidate directories for `crash-*.log`. `verified` is true only for the
 * macOS path named by the desktop diagnostics doc, and for an explicit
 * `DSH_DESKTOP_LOG_DIR` / `logDir` the caller pointed at.
 */
export function crashLogCandidates({ platform = process.platform, home = homedir(), env = process.env, logDir } = {}) {
  const explicit = logDir || (env.DSH_DESKTOP_LOG_DIR !== undefined && String(env.DSH_DESKTOP_LOG_DIR).trim() !== '' ? env.DSH_DESKTOP_LOG_DIR : '')
  if (explicit) return [{ dir: resolve(String(explicit)), kind: 'explicit', verified: true }]
  const dirs = []
  if (platform === 'darwin') {
    dirs.push({
      dir: join(home, 'Library', 'Logs', DESKTOP_PRODUCT_NAME),
      kind: 'macos-cfbundle',
      verified: true,
    })
  } else if (platform === 'win32') {
    const appData = env.APPDATA
    if (appData) {
      dirs.push({
        dir: join(appData, ...DESKTOP_PACKAGE_DIR, 'logs'),
        kind: 'win-userdata-package-name',
        verified: false,
      })
      dirs.push({
        dir: join(appData, DESKTOP_PRODUCT_NAME, 'logs'),
        kind: 'win-userdata-product-name',
        verified: false,
      })
    }
  } else {
    const config = env.XDG_CONFIG_HOME !== undefined && String(env.XDG_CONFIG_HOME).trim() !== ''
      ? String(env.XDG_CONFIG_HOME)
      : join(home, '.config')
    dirs.push({
      dir: join(config, ...DESKTOP_PACKAGE_DIR, 'logs'),
      kind: 'linux-userdata-package-name',
      verified: false,
    })
    dirs.push({
      dir: join(config, DESKTOP_PRODUCT_NAME, 'logs'),
      kind: 'linux-userdata-product-name',
      verified: false,
    })
  }
  const seen = new Set()
  return dirs.filter((item) => {
    if (seen.has(item.dir)) return false
    seen.add(item.dir)
    return true
  })
}

export function timeFromCrashName(name) {
  const match = String(name).match(/^crash-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z-/)
  if (!match) return null
  const iso = `${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`
  const parsed = Date.parse(iso)
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString()
}

function timeFromReport(name, text) {
  const header = String(text || '').match(/^time:\s*(\S+)/m)
  if (header) {
    const parsed = Date.parse(header[1])
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString()
  }
  return timeFromCrashName(name)
}

function sourceFromName(name) {
  const match = String(name).match(/-(host|web-boot|renderer|main)\.log$/)
  return match ? match[1] : null
}

/** Package names from a path, outer `node_modules` segment first. `.pnpm` slugs are included. */
export function packagesInPath(filePath) {
  const parts = String(filePath || '').replaceAll('\\', '/').split('/')
  const found = []
  const push = (name) => {
    if (name && !found.includes(name)) found.push(name)
  }
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i] !== 'node_modules') continue
    const next = parts[i + 1]
    if (!next || next === '.' || next === '..') continue
    if (next === '.pnpm') {
      const slug = parts[i + 2] || ''
      const scoped = slug.match(/^(@[^@+]+)\+([^@+_]+)/)
      if (scoped) push(`${scoped[1]}/${scoped[2]}`)
      else {
        const plain = slug.match(/^([^@+_]+)/)
        if (plain && plain[1]) push(plain[1])
      }
      continue
    }
    if (next.startsWith('@')) {
      const name = parts[i + 2]
      if (name) push(`${next}/${name}`)
    } else push(next)
  }
  return found
}

export function extractFramePaths(text) {
  const paths = []
  const lines = String(text || '').split(/\r?\n/)
  for (const line of lines) {
    if (!line.includes('node_modules') && !line.includes('node:')) continue
    const match = line.match(/((?:[A-Za-z]:)?[^()\s'"]*node_modules[^()\s'"]*\.(?:js|cjs|mjs|ts|cts|mts|node))/)
    if (!match) continue
    const file = match[1].replace(/^file:\/\//, '')
    if (!paths.includes(file)) paths.push(file)
  }
  return paths
}

function normalize(file) {
  return String(file || '').replaceAll('\\', '/')
}

function underDir(file, dir) {
  const base = normalize(dir).replace(/\/$/, '')
  const target = normalize(file)
  return target === base || target.startsWith(`${base}/`)
}

function pluginByName(plugins, name) {
  return (plugins || []).find((plugin) => plugin.name === name) || null
}

/**
 * Map a stack to one installed plugin. Third-party plugins win over official
 * `@deepseek-ai/*` frames and over UndoHaven. UndoHaven is blamed only when
 * it is the only plugin package in the stack.
 */
export function attributeCrash(text, plugins) {
  const frames = extractFramePaths(text).map((file) => ({ file, packages: packagesInPath(file) }))
  let thirdParty = null
  let selfHit = null
  let sawOfficial = false
  const longest = (list) => list.reduce((best, plugin) => {
    if (!best || normalize(plugin.dir).length > normalize(best.dir).length) return plugin
    return best
  }, null)
  for (const frame of frames) {
    const dirHits = (plugins || []).filter((plugin) => plugin?.dir && underDir(frame.file, plugin.dir))
    const named = [...frame.packages].reverse().map((name) => pluginByName(plugins, name)).filter(Boolean)
    const candidates = [...dirHits, ...named]
    if (candidates.some((plugin) => isOfficialPackage(plugin.name)) || frame.packages.some((name) => isOfficialPackage(name))) {
      sawOfficial = true
    }
    const third = longest(dirHits.filter((plugin) => !isOfficialPackage(plugin.name) && !isSelfPackage(plugin.name)))
      || named.find((plugin) => !isOfficialPackage(plugin.name) && !isSelfPackage(plugin.name))
    if (third) {
      if (!thirdParty) thirdParty = third
      continue
    }
    const self = longest(dirHits.filter((plugin) => isSelfPackage(plugin.name)))
      || named.find((plugin) => isSelfPackage(plugin.name))
    if (self && !selfHit) selfHit = self
  }
  if (thirdParty) return { plugin: publicPlugin(thirdParty), reason: 'third-party', frames }
  if (selfHit) return { plugin: publicPlugin(selfHit), reason: 'self', frames }
  return { plugin: null, reason: sawOfficial || frames.length ? (sawOfficial ? 'official-only' : 'unattributed') : 'unattributed', frames }
}

function publicPlugin(plugin) {
  return {
    name: plugin.name,
    version: plugin.version || null,
    profile: plugin.profile || null,
    dir: plugin.dir || null,
  }
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

async function writeHistory(dataDir, value) {
  const file = historyPath(dataDir)
  await mkdir(dataDir, { recursive: true })
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
}

export async function readCrashHistory(dataDir) {
  const body = await readJson(historyPath(dataDir))
  return {
    seen: Array.isArray(body?.seen) ? body.seen.filter((item) => typeof item === 'string') : [],
    events: Array.isArray(body?.events) ? body.events : [],
  }
}

export function repeatedCrashes(events, now = Date.now()) {
  const cutoff = now - CRASH_WINDOW_MS
  const counts = new Map()
  for (const event of events || []) {
    if (!event?.plugin) continue
    const at = Date.parse(event.at)
    if (Number.isNaN(at) || at < cutoff || at > now) continue
    const row = counts.get(event.plugin) || {
      plugin: event.plugin,
      profile: event.profile || null,
      count: 0,
      latestAt: event.at,
    }
    row.count += 1
    row.profile = event.profile || row.profile
    if (at >= Date.parse(row.latestAt)) row.latestAt = event.at
    counts.set(event.plugin, row)
  }
  return [...counts.values()].filter((row) => row.count >= CRASH_REPEAT)
}

/** The snapshot Guard kept from before the last update. Not a second version store. */
export function previousRetainedPoint(record) {
  const history = Array.isArray(record?.history) ? record.history : []
  if (record?.pinnedId && record.pinnedId !== record.snapshotId) {
    return history.find((item) => item.snapshotId === record.pinnedId) || { snapshotId: record.pinnedId }
  }
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const item = history[i]
    if (!item?.snapshotId || item.snapshotId === record?.snapshotId) continue
    return item
  }
  return null
}

async function collectReports(directories, extraFiles) {
  const reports = []
  for (const item of directories || []) {
    let names = []
    try {
      names = await readdir(item.dir)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      continue
    }
    for (const name of names) {
      if (!CRASH_REPORT_NAME.test(name)) continue
      reports.push({ name, path: join(item.dir, name), directory: item })
    }
  }
  for (const file of extraFiles || []) {
    if (!file?.path) continue
    reports.push({ name: file.name || file.path, path: file.path, explicit: true })
  }
  reports.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return reports
}

async function readReport(report) {
  let st
  try {
    st = await lstat(report.path)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  if (st.isSymbolicLink() || !st.isFile()) return null
  if (st.size > 2 * 1024 * 1024) return null
  const raw = await readFile(report.path, 'utf8')
  const text = raw.length > MAX_REPORT_BYTES ? raw.slice(0, MAX_REPORT_BYTES) : raw
  const named = CRASH_REPORT_NAME.test(report.name) ? timeFromReport(report.name, text) : null
  const at = named || timeFromReport(report.name, text) || new Date(st.mtimeMs).toISOString()
  return {
    id: report.name,
    path: report.path,
    source: sourceFromName(report.name),
    at,
    text,
  }
}

function promptFor(row, point) {
  const rollback = point?.snapshotId
    ? { snapshotId: point.snapshotId, version: point.version || null, spec: point.spec || null }
    : null
  const version = rollback?.spec || rollback?.version
  const zh = rollback
    ? `最近 24 小时内，${row.count} 次桌面宿主崩溃被归因到第三方插件 ${row.plugin}。可以禁用它，或回滚到 Guard 在上次更新前保留的版本${version ? `（${version}）` : ''}。禁用和回滚在下次启动时生效。UndoHaven 是非官方第三方工具，与 DeepSeek 无关。`
    : `最近 24 小时内，${row.count} 次桌面宿主崩溃被归因到第三方插件 ${row.plugin}。可以禁用它。还没有更新前保留的版本可以回滚。禁用在下次启动时生效。UndoHaven 是非官方第三方工具，与 DeepSeek 无关。`
  const en = rollback
    ? `In the last 24 hours, ${row.count} desktop host crashes were attributed to the third-party plugin ${row.plugin}. You can disable it, or roll back to the version Guard retained before the last update${version ? ` (${version})` : ''}. Disable and rollback apply on the next launch. UndoHaven is an unofficial third-party tool and is not affiliated with DeepSeek.`
    : `In the last 24 hours, ${row.count} desktop host crashes were attributed to the third-party plugin ${row.plugin}. You can disable it. Guard has no retained pre-update version to roll back to. Disable applies on the next launch. UndoHaven is an unofficial third-party tool and is not affiliated with DeepSeek.`
  return { plugin: row.plugin, profile: row.profile, count: row.count, latestAt: row.latestAt, rollback, zh, en }
}

export async function inspectCrashGuard(opts) {
  if (opts.tier !== 'pro') throw crashProRequired()
  const plugins = opts.plugins || await listInstalledPlugins(opts.dshHome)
  const directories = opts.directories || crashLogCandidates({
    platform: opts.platform,
    home: opts.home,
    env: opts.env || process.env,
    logDir: opts.logDir,
  })
  const history = await readCrashHistory(opts.dataDir)
  const seen = new Set(history.seen)
  const reports = []
  const found = await collectReports(directories, opts.files)
  for (const file of found) {
    if (seen.has(file.name)) continue
    const report = await readReport(file)
    if (!report) continue
    const attributed = attributeCrash(report.text, plugins)
    const record = {
      id: report.id,
      path: report.path,
      source: report.source,
      at: report.at,
      plugin: attributed.plugin?.name || null,
      profile: attributed.plugin?.profile || null,
      reason: attributed.reason,
    }
    reports.push(record)
    const canRemember = attributed.plugin || plugins.length > 0
    if (!canRemember) continue
    seen.add(report.id)
    if (attributed.plugin) {
      history.events.push({
        at: report.at,
        plugin: attributed.plugin.name,
        profile: attributed.plugin.profile,
        report: report.id,
        reason: attributed.reason,
      })
    }
  }
  if (history.events.length > MAX_EVENTS) history.events.splice(0, history.events.length - MAX_EVENTS)
  const seenList = [...seen]
  if (seenList.length > MAX_SEEN) seenList.splice(0, seenList.length - MAX_SEEN)
  await writeHistory(opts.dataDir, { seen: seenList, events: history.events })
  const now = opts.now ?? Date.now()
  const baseline = await readBaseline(opts.dataDir)
  const prompts = []
  for (const row of repeatedCrashes(history.events, now)) {
    const point = previousRetainedPoint(baseline.plugins?.[row.plugin])
    prompts.push(promptFor(row, point))
  }
  return { tier: 'pro', reports, prompts, events: history.events, directories }
}

async function requireBlamed(dataDir, name) {
  const history = await readCrashHistory(dataDir)
  if (!history.events.some((event) => event.plugin === name)) {
    throw new HouhuiError('not_attributed', '还没有把崩溃归因到这个插件。', 'No crash has been attributed to this plugin.', { exitCode: 1 })
  }
}

export async function disableCrashPlugin(opts) {
  if (opts.tier !== 'pro') throw crashProRequired()
  const name = opts.name
  if (!name) throw new HouhuiError('need_plugin', '用法：undohaven guard crash disable <plugin>', 'Usage: undohaven guard crash disable <plugin>')
  await requireBlamed(opts.dataDir, name)
  const plugins = (opts.plugins || await listInstalledPlugins(opts.dshHome)).filter((plugin) => plugin.name === name)
  if (!plugins.length) {
    throw new HouhuiError('no_plugin', '这个插件没有装在当前的 dsh profile 里。', 'That plugin is not installed in the current dsh profile.', { exitCode: 1 })
  }
  for (const plugin of plugins) await disableBlocked(opts.dshHome, plugin)
  return {
    name,
    disabled: true,
    profiles: plugins.map((plugin) => plugin.profile),
    zh: `已禁用 ${name}。下次启动 dsh 时不会加载它。`,
    en: `Disabled ${name}. The next dsh launch will not load it.`,
  }
}

export async function rollbackCrashPlugin(opts) {
  if (opts.tier !== 'pro') throw crashProRequired()
  const name = opts.name
  if (!name) throw new HouhuiError('need_plugin', '用法：undohaven guard crash rollback <plugin>', 'Usage: undohaven guard crash rollback <plugin>')
  await requireBlamed(opts.dataDir, name)
  const baseline = await readBaseline(opts.dataDir)
  const point = previousRetainedPoint(baseline.plugins?.[name])
  if (!point?.snapshotId) {
    throw new HouhuiError('no_guard_snapshot', '还没有这个插件在更新前保留的版本。', 'Guard has no retained pre-update version for this plugin.', { exitCode: 1 })
  }
  const result = await rollbackGuard({
    tier: 'pro',
    dataDir: opts.dataDir,
    name,
    to: point.snapshotId,
    applyPlugin: opts.applyPlugin,
    restore: opts.restore,
  })
  return { ...result, point: result.point || point }
}
