import { lstat, mkdir, readdir, readFile, rename, stat } from 'node:fs/promises'
import { basename, join, sep } from 'node:path'
import { runProcess } from './proc.js'
import { writeReplacing } from './safe-write.js'
import { isAlwaysSecret } from './scan.js'

/**
 * Profile copies of @deepseek-ai/dsh-* that do not match the host, plus a
 * static 0.2.3-alpha.3 hint for plugins that are already installed.
 * Read-only scan. Repair tries `dsh plugin remove` and, when that command is
 * missing or the marketplace answers not-removable, moves the replaced
 * profile copies aside and drops the dependency. The host's own copies then
 * load again. Session files are not deleted.
 */

export const RELEASE_023 = '0.2.3-alpha.3'
export const RELEASE_URL = 'https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.3'

export const COMPAT_LINKS = Object.freeze({
  shadow: 'https://github.com/deepseek-ai/deepseek-harness/discussions/14486',
  skills: 'https://github.com/deepseek-ai/deepseek-harness/discussions/14515',
  desktop: 'https://github.com/deepseek-ai/deepseek-harness/discussions/14497',
  rescue: 'https://github.com/deepseek-ai/deepseek-harness/discussions/14671',
  overlay: 'https://github.com/deepseek-ai/deepseek-harness/discussions/14924',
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

const PLATFORM_ALIAS = {
  macos: 'darwin',
  mac: 'darwin',
  osx: 'darwin',
  windows: 'win32',
  win: 'win32',
}

export function canonicalPlatform(name) {
  const text = String(name || '').trim().toLowerCase()
  return PLATFORM_ALIAS[text] || text
}

/** `dsh.bundle.platforms`, then `dsh.platforms`, then npm `os`. Omission means every platform. */
export function declaredPlatforms(manifest) {
  const listed = manifest?.dsh?.platforms || manifest?.dsh?.bundle?.platforms || manifest?.os
  if (!Array.isArray(listed) || listed.length === 0) return null
  const names = []
  for (const item of listed) {
    if (typeof item !== 'string') continue
    const text = item.trim()
    if (text) names.push(text)
  }
  return names.length ? names : null
}

export function platformExcludesHost(manifest, platform) {
  const listed = declaredPlatforms(manifest)
  const host = canonicalPlatform(platform)
  if (!listed || !host) return null
  if (listed.map((item) => canonicalPlatform(item)).includes(host)) return null
  return { platforms: listed, platform: host }
}

export function hostVersionSkew(manifest, hostVersion) {
  if (!hostVersion || !manifest || typeof manifest !== 'object') return []
  const skewed = []
  for (const bag of [manifest.dependencies, manifest.peerDependencies, manifest.optionalDependencies]) {
    for (const [name, spec] of Object.entries(bag || {})) {
      if (typeof spec !== 'string' || !name.startsWith('@deepseek-ai/dsh')) continue
      if (/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(spec) && spec !== hostVersion) skewed.push(`${name}@${spec}`)
    }
  }
  return skewed
}

function platformList(manifest) {
  return declaredPlatforms(manifest)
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
      zh: `${item.name}@${item.version} 在 profile 里，宿主是 ${host}。加载器会先用这份旧包，版本守卫只在 stderr 打一行，Workspace / Session 会一直 pending。带进来的 bundle 是 ${chainText}。同类新建失败还会出现 ${COMPAT_QUOTES.skills}。会话文件还在磁盘上，是核心包被顶替了。市场若报 not-removable（这个插件由桌面端自己管理），修复会把顶替的包挪走并删掉依赖。${COMPAT_LINKS.overlay}`,
      en: `${item.name}@${item.version} is installed in the profile and the host is ${host}. The loader prefers this older copy, the version guard only prints a line on stderr, and Workspace / Session stay pending. The bundle that brought it in is ${chainText}. A similar new-session failure is ${COMPAT_QUOTES.skills}. ${COMPAT_QUOTES.workspace} The session files are still on disk; host packages in the profile were replaced. If the marketplace reports not-removable (the desktop manages this plugin), repair moves those copies aside and drops the dependency. ${COMPAT_LINKS.overlay}`,
    }))
  }
  for (const name of direct) {
    const item = installed.get(name)
    if (!item) continue
    const hosts = platformList(item.manifest)
    if (!hosts || hosts.map((item) => canonicalPlatform(item)).includes(canonicalPlatform(platform))) continue
    const official = name.startsWith('@deepseek-ai/')
    findings.push(finding({
      level: official ? 'error' : 'warn',
      code: 'unsupported_bundle_platform',
      path: `profiles/${profile}/node_modules/${name}/package.json`,
      profile,
      repairable: official,
      quote: `UnsupportedBundlePlatformError: Bundle supports Host platforms ${hosts.join(', ')}; the DSH Host is running ${platform}`,
      url: COMPAT_LINKS.overlay,
      detail: { name, platforms: hosts, platform, official },
      zh: `${name} 声明只支持 ${hosts.join(', ')}，当前宿主是 ${platform}。bundle 会被跳过，但它装进 profile 的依赖还会留着。安装前用 undohaven guard preflight 拦截官方插件。装上之后市场可能以 not-removable 拒绝卸载。`,
      en: `${name} declares Host platforms ${hosts.join(', ')} and this host is ${platform}. The bundle is skipped, and the dependencies it installed in the profile stay behind. undohaven guard preflight blocks an official plugin with this mismatch before install. After install the marketplace can refuse uninstall with not-removable.`,
    }))
  }
  for (const name of direct) {
    if (name.startsWith('@deepseek-ai/dsh-')) continue
    const item = installed.get(name)
    if (!item) continue
    findings.push(...await hintForPackage(profile, item))
  }
  for (const item of installed.values()) {
    if (item.name.startsWith('@deepseek-ai/')) continue
    const deps = hostRuntimeDeps(item.manifest)
    if (!deps.length) continue
    const overwritten = deps.filter((dep) => {
      const copy = installed.get(dep.name)
      return !!(host && copy?.version && copy.version !== host)
    })
    findings.push(finding({
      level: overwritten.length ? 'error' : 'warn',
      code: 'host_package_dependency',
      path: `profiles/${profile}/node_modules/${item.name}/package.json`,
      profile,
      repairable: overwritten.length > 0,
      url: COMPAT_LINKS.rescue,
      detail: {
        plugin: item.name,
        rowId: item.name,
        deps: deps.map((dep) => dep.name),
        specs: deps.map((dep) => `${dep.name}@${dep.spec}`),
        overwritten: overwritten.map((dep) => dep.name),
      },
      zh: overwritten.length
        ? `${item.name} 把 ${overwritten.map((dep) => dep.name).join(', ')} 写成了自己的依赖，profile 里的版本和宿主 ${host} 不一致。宿主可能只报有几个必需插件没激活，不写出名字。`
        : `${item.name} 把 ${deps.map((dep) => dep.name).join(', ')} 写成了自己的依赖。当前版本和宿主一致，仍可能在下次安装时盖住宿主的同名包。`,
      en: overwritten.length
        ? `${item.name} declares ${overwritten.map((dep) => dep.name).join(', ')} as its own dependency, and the profile copy does not match host ${host}. The desktop can report only that some required plugins did not activate, without naming them.`
        : `${item.name} declares ${deps.map((dep) => dep.name).join(', ')} as its own dependency. The installed version matches the host, and a later install can still overwrite the host copy.`,
    }))
  }
  return findings
}

function hostRuntimeDeps(manifest) {
  const deps = []
  for (const bag of [manifest?.dependencies, manifest?.optionalDependencies]) {
    for (const [name, spec] of Object.entries(bag || {})) {
      if (typeof spec === 'string' && name.startsWith('@deepseek-ai/dsh-')) deps.push({ name, spec })
    }
  }
  return deps
}

export function parseRequiredActivation(text) {
  const source = String(text || '')
  const match = /startup failed:\s*(\d+)\s+required plugins? did not activate/.exec(source)
  if (!match) return null
  const named = []
  const seen = new Set()
  for (const line of source.split(/\r?\n/)) {
    const id = /^\s+([-A-Za-z0-9_.:@/]+) \(required\)/.exec(line)
    if (!id || seen.has(id[1])) continue
    seen.add(id[1])
    named.push(id[1])
  }
  return { count: Number(match[1]), named, quote: match[0] }
}

export function pluginsFromEperm(text) {
  const names = []
  const re = /EPERM: operation not permitted, open '([^']+)'/g
  let match = re.exec(String(text || ''))
  while (match) {
    const parts = match[1].split(/[/\\]+/)
    const at = parts.lastIndexOf('node_modules')
    if (at >= 0 && parts[at + 1]) {
      const scope = parts[at + 1]
      const name = scope.startsWith('@') && parts[at + 2] ? `${scope}/${parts[at + 2]}` : scope
      if (!name.startsWith('@deepseek-ai/') && !names.includes(name)) names.push(name)
    }
    match = re.exec(String(text || ''))
  }
  return names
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

async function listProfileNames(dshHome) {
  let entries = []
  try {
    entries = await readdir(join(dshHome, 'profiles'), { withFileTypes: true })
  } catch {
    return []
  }
  return entries.filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && /^[\w.-]+$/.test(entry.name)).map((entry) => entry.name)
}

/**
 * Read-only out-of-host scan. Reuses the shadow check. Never writes.
 */
export async function rescueScan(dshHome, opts = {}) {
  const env = opts.env || {}
  const profiles = await listProfileNames(dshHome)
  const findings = []
  for (const profile of profiles) {
    findings.push(...await inspectProfileCompat(dshHome, profile, {
      shipped: opts.shipped || null,
      platform: opts.platform,
      env,
    }))
  }
  const logs = await inspectStartupLogs(dshHome, { ...opts, env })
  findings.push(...logs.findings)
  const text = logs.files.map((file) => file.text).join('\n')
  const required = parseRequiredActivation(text)
  if (required) {
    const suspects = findings.filter((item) => item.code === 'host_package_dependency').map((item) => item.detail.plugin)
    findings.push(finding({
      level: 'error',
      code: 'required_plugins_inactive',
      path: 'logs',
      repairable: false,
      quote: required.quote,
      url: COMPAT_LINKS.rescue,
      detail: { count: required.count, named: required.named, suspects },
      zh: required.named.length
        ? `启动失败原文只说 ${required.count} 个必需插件没激活。同一份日志写出的 id 是：${required.named.join(', ')}。把宿主包写成依赖的插件：${suspects.join(', ') || '没有'}。`
        : `启动失败原文只说 ${required.count} 个必需插件没激活，日志里没有 id。把宿主包写成依赖的插件：${suspects.join(', ') || '没有'}。`,
      en: required.named.length
        ? `Startup failed and the summary only said ${required.count} required plugins did not activate. The same log names: ${required.named.join(', ')}. Plugins that declare a host package as a dependency: ${suspects.join(', ') || 'none'}.`
        : `Startup failed and the summary only said ${required.count} required plugins did not activate. The log did not name their ids. Plugins that declare a host package as a dependency: ${suspects.join(', ') || 'none'}.`,
    }))
  }
  for (const name of pluginsFromEperm(text)) {
    findings.push(finding({
      level: 'warn',
      code: 'plugin_io_fatal',
      path: `node_modules/${name}`,
      repairable: true,
      quote: 'EPERM: operation not permitted, open',
      url: COMPAT_LINKS.rescue,
      detail: { plugin: name, rowId: name },
      zh: `${name} 在启动时写盘被拒绝，这个异常会把宿主一起带崩。停用它不需要宿主还在运行。`,
      en: `${name} hit a write error during startup, and that exception can take the host down with it. Disabling the row does not need the host to be running.`,
    }))
  }
  const errors = findings.filter((item) => item.level === 'error').length
  const warnings = findings.filter((item) => item.level === 'warn').length
  return {
    dshHome,
    mode: 'read-only',
    profiles,
    findings,
    errors,
    warnings,
    ok: errors === 0,
  }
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
    const text = `${error?.stderr || ''}\n${error?.stdout || ''}\n${error?.message || ''}`
    if (/not-removable/.test(text)) return { ...planned, removed: false, reason: 'not-removable' }
    const code = error?.exitCode
    return { ...planned, removed: false, reason: code ? `exit ${code}` : 'remove-failed' }
  }
}

/**
 * Offline uninstall for a plugin the marketplace will not remove.
 * Drops the dependency and moves profile copies of @deepseek-ai/* that are
 * not the host version into profiles/<profile>/.undohaven-aside/. The app's
 * own copies then resolve again. Session and workspace files stay put.
 */
export async function forceRemoveOfficialOverlay(opts) {
  const profile = opts.profile
  const bundle = opts.bundle
  if (!/^[\w.-]+$/.test(profile || '') || !BUNDLE_NAME.test(bundle || '')) {
    return { removed: false, reason: 'bad-name', moved: [], aside: null, dropped: false }
  }
  const dir = join(opts.dshHome, 'profiles', profile)
  const pkgPath = join(dir, 'package.json')
  let pkg = null
  try {
    pkg = JSON.parse((await readFile(pkgPath, 'utf8')).replace(/^\uFEFF/, ''))
  } catch {
    pkg = null
  }
  let dropped = false
  if (pkg && typeof pkg === 'object' && !Array.isArray(pkg)) {
    for (const bag of ['dependencies', 'optionalDependencies', 'devDependencies']) {
      if (pkg[bag] && Object.prototype.hasOwnProperty.call(pkg[bag], bundle)) {
        delete pkg[bag][bundle]
        dropped = true
      }
    }
  }
  const host = opts.host || null
  const listed = new Set(Array.isArray(opts.packages) ? opts.packages : [])
  const scope = join(dir, 'node_modules', '@deepseek-ai')
  let names = []
  try {
    names = await readdir(scope)
  } catch {
    names = []
  }
  const moving = []
  for (const name of names) {
    if (!name || name.startsWith('.') || name.includes('/') || name.includes('\\') || name.includes('..')) continue
    const full = `@deepseek-ai/${name}`
    let version = null
    try {
      const manifest = JSON.parse((await readFile(join(scope, name, 'package.json'), 'utf8')).replace(/^\uFEFF/, ''))
      version = typeof manifest.version === 'string' ? manifest.version : null
    } catch {
      version = null
    }
    const skewed = host ? !!(version && version !== host) : listed.has(full)
    if (skewed || full === bundle) moving.push(name)
  }
  if (!dropped && moving.length === 0) {
    return { removed: false, reason: 'nothing-to-remove', moved: [], aside: null, dropped: false }
  }
  const stamp = new Date(opts.now || Date.now()).toISOString().replace(/[:.]/g, '-')
  const asideRel = `profiles/${profile}/.undohaven-aside/${stamp}`
  const aside = join(dir, '.undohaven-aside', stamp, 'node_modules', '@deepseek-ai')
  const moved = []
  if (moving.length) await mkdir(aside, { recursive: true })
  for (const name of moving) {
    const src = join(scope, name)
    try {
      const st = await lstat(src)
      if (st.isSymbolicLink() || !st.isDirectory()) continue
      await rename(src, join(aside, name))
      moved.push(`@deepseek-ai/${name}`)
    } catch {
      /* already gone, or not a directory we can move */
    }
  }
  if (dropped && pkg) {
    const placed = await writeReplacing(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)
    if (!placed.ok) {
      const error = new Error(placed.warning || 'hard link')
      error.code = 'hard_link'
      throw error
    }
  }
  return {
    removed: dropped || moved.length > 0,
    reason: 'forced',
    moved,
    aside: moved.length ? asideRel : null,
    dropped,
  }
}
