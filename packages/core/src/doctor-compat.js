import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, join, sep } from 'node:path'
import { runProcess } from './proc.js'
import { isAlwaysSecret } from './scan.js'

/**
 * Profile copies of @deepseek-ai/dsh-* that do not match the host, plus a
 * static 0.2.3-alpha.3 hint for plugins that are already installed.
 * Read-only. Repair calls `dsh plugin --profile <name> remove <bundle>`
 * and does not delete node_modules itself.
 */

export const RELEASE_023 = '0.2.3-alpha.3'
export const RELEASE_URL = 'https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.3'

export const COMPAT_LINKS = Object.freeze({
  shadow: 'https://github.com/deepseek-ai/deepseek-harness/discussions/14486',
  skills: 'https://github.com/deepseek-ai/deepseek-harness/discussions/14515',
  desktop: 'https://github.com/deepseek-ai/deepseek-harness/discussions/14497',
  release: RELEASE_URL,
})

export const COMPAT_QUOTES = Object.freeze({
  storageDomain: 'waiting for service: storageDomain',
  workspace: 'active Service "workspaceController" is unavailable',
  skills: 'waiting for skills',
  pending: '6 entries did not activate',
  migrate: 'Custom plugins and configurations need to migrate to the new APIs.',
})

const REALIGN_DIRECT = new Set([
  '@deepseek-ai/dsh-experimental-session-search',
  '@deepseek-ai/dsh-experimental-terminal-bundle',
])

const BUNDLE_NAME = /^(?:@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+$/
const LOG_LINE = /did not activate|disabling profile plugin row|waiting for service:|waiting for skills|workspaceController is unavailable/
const EXECUTOR = /registerToolExecutor|ToolExecutor|toolExecutors/
const SLOT_DOM = /@deepseek-ai\/dsh-client-ui-slots|querySelector\([^)]*slot|\[data-slot/
const SOURCE_EXT = /\.(?:js|mjs|cjs|ts|tsx)$/
const LOG_CAP = 256 * 1024
const PKG_CAP = 1024 * 1024

function finding(fields) {
  return {
    level: fields.level,
    code: fields.code,
    path: fields.path,
    profile: fields.profile || null,
    repairable: !!fields.repairable,
    zh: fields.zh,
    en: fields.en,
    quote: fields.quote || null,
    url: fields.url || null,
    detail: fields.detail || {},
  }
}

export function pinsBelow023(spec) {
  const text = String(spec || '').trim()
  if (!text || text === '*' || text === 'x') return false
  if (/^0\.2\.2(?:-[0-9A-Za-z.-]+)?$/.test(text)) return true
  if (/^<\s*0\.2\.3(?:\s|$)/.test(text)) return true
  if (/^<=\s*0\.2\.2(?:\s|$)/.test(text)) return true
  return false
}

export function officialPluginRemove(profile, bundle) {
  if (!/^[\w.-]+$/.test(profile || '')) return null
  if (!BUNDLE_NAME.test(bundle || '')) return null
  const argv = ['plugin', '--profile', profile, 'remove', bundle]
  return { argv, command: `dsh plugin --profile ${profile} remove ${bundle}` }
}

function depEdges(manifest) {
  const names = []
  for (const bag of [manifest?.dependencies, manifest?.optionalDependencies]) {
    for (const [name, spec] of Object.entries(bag || {})) {
      if (typeof spec === 'string') names.push(name)
    }
  }
  return names
}

function platformList(manifest) {
  const listed = manifest?.dsh?.platforms || manifest?.dsh?.bundle?.platforms || manifest?.os
  if (!Array.isArray(listed) || listed.length === 0) return null
  return listed.map((item) => String(item))
}

async function readJson(abs, max = PKG_CAP) {
  try {
    const st = await stat(abs)
    if (!st.isFile() || st.size > max) return null
    return JSON.parse((await readFile(abs, 'utf8')).replace(/^\uFEFF/, ''))
  } catch {
    return null
  }
}

async function readNames(dir) {
  try {
    return await readdir(dir)
  } catch {
    return []
  }
}

async function listInstalled(profileDir) {
  const root = join(profileDir, 'node_modules')
  const found = new Map()
  async function addDir(dir) {
    const manifest = await readJson(join(dir, 'package.json'))
    if (!manifest || typeof manifest.name !== 'string') return
    if (found.has(manifest.name)) return
    found.set(manifest.name, {
      name: manifest.name,
      version: typeof manifest.version === 'string' ? manifest.version : null,
      manifest,
      dir,
    })
  }
  for (const name of await readNames(join(root, '@deepseek-ai'))) {
    if (name.startsWith('.')) continue
    await addDir(join(root, '@deepseek-ai', name))
  }
  for (const name of await readNames(root)) {
    if (name.startsWith('.') || name.startsWith('@')) continue
    await addDir(join(root, name))
  }
  for (const scope of await readNames(root)) {
    if (!scope.startsWith('@') || scope === '@deepseek-ai') continue
    for (const name of await readNames(join(root, scope))) {
      await addDir(join(root, scope, name))
    }
  }
  return found
}

function blame(target, installed, direct) {
  const graph = new Map()
  for (const item of installed.values()) graph.set(item.name, depEdges(item.manifest))
  const hits = []
  for (const root of direct) {
    const prev = new Map()
    const queue = [root]
    const seen = new Set([root])
    while (queue.length) {
      const current = queue.shift()
      if (current === target && current !== root) {
        const chain = [target]
        let cursor = target
        while (cursor !== root) {
          cursor = prev.get(cursor)
          if (!cursor) break
          chain.push(cursor)
        }
        hits.push(chain.reverse())
        break
      }
      if (current === target && current === root) {
        hits.push([root])
        break
      }
      for (const next of graph.get(current) || []) {
        if (seen.has(next) || !installed.has(next)) continue
        seen.add(next)
        prev.set(next, current)
        queue.push(next)
      }
    }
  }
  return hits
}

export async function inspectProfileCompat(dshHome, profile, opts = {}) {
  const platform = opts.platform || process.platform
  const host = opts.shipped || null
  const dir = join(dshHome, 'profiles', profile)
  const profilePkg = await readJson(join(dir, 'package.json'))
  const direct = Object.entries(profilePkg?.dependencies || {})
    .filter(([, spec]) => typeof spec === 'string')
    .map(([name]) => name)
  const installed = await listInstalled(dir)
  const findings = []
  const seenShadow = new Set()
  for (const item of installed.values()) {
    if (!item.name.startsWith('@deepseek-ai/dsh-')) continue
    if (!host || !item.version || item.version === host) continue
    const chains = blame(item.name, installed, direct)
    const bundles = [...new Set(chains.map((chain) => chain[0]))]
    const transitive = bundles.some((name) => name !== item.name)
    const selfDirect = direct.includes(item.name)
    if (REALIGN_DIRECT.has(item.name) && selfDirect && !transitive) continue
    const remove = (transitive ? bundles.find((name) => name !== item.name) : bundles[0]) || (selfDirect ? item.name : null)
    if (REALIGN_DIRECT.has(remove)) continue
    const key = `${item.name}@${item.version}`
    if (seenShadow.has(key)) continue
    seenShadow.add(key)
    const command = remove ? officialPluginRemove(profile, remove) : null
    const chainText = (chains[0] || [remove, item.name].filter(Boolean)).join(' → ')
    findings.push(finding({
      level: 'error',
      code: 'shadowed_official',
      path: `profiles/${profile}/node_modules/${item.name}/package.json`,
      profile,
      repairable: !!command,
      quote: COMPAT_QUOTES.storageDomain,
      url: COMPAT_LINKS.shadow,
      detail: {
        name: item.name,
        version: item.version,
        host,
        bundles,
        remove,
        command: command?.command || null,
        argv: command?.argv || null,
        chain: chains[0] || [],
        packages: [...new Set((chains[0] || []).concat(remove ? [remove] : []))],
      },
      zh: `${item.name}@${item.version} 在 profile 里，宿主是 ${host}。加载器会先用这份旧包，版本守卫只在 stderr 打一行，Workspace / Session 会一直 pending。带进来的 bundle 是 ${chainText}。同类新建失败还会出现 ${COMPAT_QUOTES.skills}。`,
      en: `${item.name}@${item.version} is installed in the profile and the host is ${host}. The loader prefers this older copy, the version guard only prints a line on stderr, and Workspace / Session stay pending. The bundle that brought it in is ${chainText}. A similar new-session failure is ${COMPAT_QUOTES.skills}. ${COMPAT_QUOTES.workspace}`,
    }))
  }
  for (const name of direct) {
    const item = installed.get(name)
    if (!item) continue
    const hosts = platformList(item.manifest)
    if (!hosts || hosts.includes(platform)) continue
    findings.push(finding({
      level: 'warn',
      code: 'unsupported_bundle_platform',
      path: `profiles/${profile}/node_modules/${name}/package.json`,
      profile,
      quote: `UnsupportedBundlePlatformError: Bundle supports Host platforms ${hosts.join(', ')}; the DSH Host is running ${platform}`,
      url: COMPAT_LINKS.shadow,
      detail: { name, platforms: hosts, platform },
      zh: `${name} 声明只支持 ${hosts.join(', ')}，当前宿主是 ${platform}。bundle 会被跳过，但它装进 profile 的依赖还会留着。`,
      en: `${name} declares Host platforms ${hosts.join(', ')} and this host is ${platform}. The bundle is skipped, and the dependencies it installed in the profile stay behind.`,
    }))
  }
  for (const name of direct) {
    if (name.startsWith('@deepseek-ai/dsh-')) continue
    const item = installed.get(name)
    if (!item) continue
    findings.push(...await hintForPackage(profile, item))
  }
  return findings
}

async function hintForPackage(profile, item) {
  const reasons = []
  const specs = []
  for (const bag of [item.manifest.peerDependencies, item.manifest.dependencies, item.manifest.optionalDependencies]) {
    for (const [name, spec] of Object.entries(bag || {})) {
      if (!name.startsWith('@deepseek-ai/dsh') && name !== 'dsh') continue
      if (typeof spec === 'string' && pinsBelow023(spec)) specs.push(`${name}@${spec}`)
    }
  }
  const engines = item.manifest.engines?.dsh || item.manifest.engines?.['@deepseek-ai/dsh']
  if (typeof engines === 'string' && pinsBelow023(engines)) specs.push(`engines.dsh ${engines}`)
  if (specs.length) reasons.push(`peer-pin: ${specs.join(', ')}`)
  const react = item.manifest.peerDependencies?.react || item.manifest.dependencies?.react
  if (typeof react === 'string' && /^(?:\^|~)?18(?:\.|$)/.test(react)) reasons.push(`react ${react}`)
  const sourceHits = await scanPackageSource(item.dir)
  if (sourceHits.executor) reasons.push('tool-executor')
  if (sourceHits.slotDom) reasons.push('ui-slots-dom')
  if (!reasons.length) return []
  return [finding({
    level: 'warn',
    code: 'upgrade_hint',
    path: `profiles/${profile}/node_modules/${item.name}/package.json`,
    profile,
    quote: COMPAT_QUOTES.migrate,
    url: COMPAT_LINKS.release,
    detail: { name: item.name, version: item.version, reasons, target: RELEASE_023 },
    zh: `${item.name} 可能要按 ${RELEASE_023} 迁移（${reasons.join('; ')}）。这只是静态提示，不会改这个插件。桌面端很多机器仍停在 0.2.2-rc.5。${COMPAT_LINKS.desktop}`,
    en: `${item.name} may need the ${RELEASE_023} migration (${reasons.join('; ')}). This is a static hint. The plugin is not rewritten. Many desktop installs are still on 0.2.2-rc.5. ${COMPAT_LINKS.desktop}`,
  })]
}

async function scanPackageSource(dir) {
  const hits = { executor: false, slotDom: false }
  const files = []
  async function take(folder, depth) {
    if (depth > 2 || files.length > 20) return
    let entries = []
    try {
      entries = await readdir(folder, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.') || entry.isSymbolicLink()) continue
      const abs = join(folder, entry.name)
      if (entry.isDirectory() && depth < 2 && (entry.name === 'lib' || entry.name === 'src' || entry.name === 'dist')) {
        await take(abs, depth + 1)
      } else if (entry.isFile() && SOURCE_EXT.test(entry.name)) files.push(abs)
    }
  }
  await take(dir, 0)
  for (const abs of files) {
    if (hits.executor && hits.slotDom) break
    try {
      const st = await stat(abs)
      if (!st.isFile() || st.size > 200_000) continue
      const text = await readFile(abs, 'utf8')
      if (EXECUTOR.test(text)) hits.executor = true
      if (SLOT_DOM.test(text)) hits.slotDom = true
    } catch {
      /* unreadable source is not a hint */
    }
  }
  return hits
}

function relFrom(root, abs) {
  const base = root.endsWith(sep) ? root : root + sep
  return (abs.startsWith(base) ? abs.slice(base.length) : abs).split(sep).join('/')
}

function skipSecret(name) {
  return isAlwaysSecret(name) || name === '.env' || name === '.credentials.yaml' || name.startsWith('.env.')
}

async function logDirs(dshHome, opts) {
  const env = opts.env || {}
  const dirs = []
  if (typeof opts.logDir === 'string' && opts.logDir) dirs.push(opts.logDir)
  if (typeof env.UNDOHAVEN_DSH_LOG_DIR === 'string' && env.UNDOHAVEN_DSH_LOG_DIR) dirs.push(env.UNDOHAVEN_DSH_LOG_DIR)
  if (typeof env.APPDATA === 'string' && env.APPDATA) dirs.push(join(env.APPDATA, '@deepseek-ai', 'dsh-desktop', 'logs'))
  if (dshHome) dirs.push(join(dshHome, 'logs'))
  return dirs
}

export async function collectStartupLogs(dshHome, opts = {}) {
  const files = []
  const seen = new Set()
  for (const dir of await logDirs(dshHome, opts)) {
    let entries = []
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (files.length >= 5) break
      if (!entry.isFile() || entry.isSymbolicLink() || skipSecret(entry.name)) continue
      const abs = join(dir, entry.name)
      if (seen.has(abs)) continue
      seen.add(abs)
      let st
      try {
        st = await stat(abs)
      } catch {
        continue
      }
      if (st.size === 0 || st.size > 8 * 1024 * 1024) continue
      const buf = await readFile(abs)
      const tail = buf.length > LOG_CAP ? buf.subarray(buf.length - LOG_CAP) : buf
      const text = tail.toString('utf8')
      const inside = dshHome && abs.startsWith(dshHome.endsWith(sep) ? dshHome : dshHome + sep)
      const rel = inside ? relFrom(dshHome, abs) : `startup-logs/${basename(abs)}`
      files.push({
        root: 'dsh',
        rel,
        abs,
        bytes: tail,
        text,
        mtimeMs: st.mtimeMs,
        mode: st.mode || 0o600,
      })
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return files.slice(0, 5)
}

export async function inspectStartupLogs(dshHome, opts = {}) {
  const files = await collectStartupLogs(dshHome, opts)
  const findings = []
  for (const file of files) {
    const lines = file.text.split(/\r?\n/).filter((line) => LOG_LINE.test(line)).slice(0, 8)
    if (!lines.length) continue
    findings.push(finding({
      level: 'warn',
      code: 'startup_log',
      path: file.rel,
      quote: lines.join('\n'),
      url: COMPAT_LINKS.shadow,
      detail: { lines: lines.length },
      zh: '最近一次启动日志里有服务没起来的记录。下次启动可能会把这份日志清掉，修复前的加密快照会带上它。',
      en: 'A recent startup log says a service did not activate. The next launch can truncate that log, so the encrypted snapshot taken before repair keeps a copy.',
    }))
  }
  return { findings, files }
}

export async function shadowSnapshotFiles(dshHome, findings) {
  const files = []
  const seen = new Set()
  for (const item of findings) {
    if (item.code !== 'shadowed_official' || !item.profile) continue
    const names = item.detail.packages?.length ? item.detail.packages : [item.detail.name, item.detail.remove].filter(Boolean)
    for (const name of names) {
      const dir = join(dshHome, 'profiles', item.profile, 'node_modules', ...name.split('/'))
      await walkPackage(dir, `profiles/${item.profile}/node_modules/${name}`, files, seen)
    }
  }
  return files
}

async function walkPackage(dir, rel, files, seen) {
  if (seen.has(rel) || files.length > 80) return
  seen.add(rel)
  let entries = []
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (files.length > 80) return
    if (entry.isSymbolicLink()) continue
    if (entry.name === 'node_modules' || entry.name === '.ignored' || skipSecret(entry.name)) continue
    const abs = join(dir, entry.name)
    const child = `${rel}/${entry.name}`
    if (entry.isDirectory()) {
      await walkPackage(abs, child, files, seen)
      continue
    }
    if (!entry.isFile()) continue
    let st
    try {
      st = await stat(abs)
    } catch {
      continue
    }
    if (st.size > PKG_CAP) continue
    files.push({ root: 'dsh', rel: child, abs, mtimeMs: st.mtimeMs, mode: st.mode })
  }
}

async function findDsh(env, dshHome) {
  const candidates = []
  if (typeof env?.UNDOHAVEN_DSH === 'string' && env.UNDOHAVEN_DSH) candidates.push(env.UNDOHAVEN_DSH)
  if (dshHome) candidates.push(join(dshHome, 'dsh-runtimes', 'dsh-primary-runtime', 'bin', process.platform === 'win32' ? 'dsh.exe' : 'dsh'))
  for (const candidate of candidates) {
    try {
      const st = await stat(candidate)
      if (st.isFile()) return candidate
    } catch {
      /* next */
    }
  }
  return null
}

export async function runOfficialRemove(opts) {
  const planned = officialPluginRemove(opts.profile, opts.bundle)
  if (!planned) return { removed: false, reason: 'bad-bundle-name', command: null, argv: null }
  if (opts.removeBundle === false) return { ...planned, removed: false, reason: 'skipped' }
  if (typeof opts.removeBundle === 'function') {
    const result = await opts.removeBundle({
      profile: opts.profile,
      bundle: opts.bundle,
      command: planned.command,
      argv: planned.argv,
      dshHome: opts.dshHome,
    })
    return { ...planned, removed: result?.removed !== false, reason: result?.reason || null }
  }
  const bin = await findDsh(opts.env, opts.dshHome)
  if (!bin) return { ...planned, removed: false, reason: 'dsh-missing' }
  try {
    await runProcess(bin, planned.argv, { env: opts.env, stdio: 'pipe', cwd: opts.dshHome })
    return { ...planned, removed: true, reason: null }
  } catch (error) {
    const code = error?.exitCode
    return { ...planned, removed: false, reason: code ? `exit ${code}` : 'remove-failed' }
  }
}
