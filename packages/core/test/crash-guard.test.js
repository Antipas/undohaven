import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { main } from '../../cli/src/main.js'
import {
  attributeCrash,
  crashLogCandidates,
  crashProRequired,
  disableCrashPlugin,
  inspectCrashGuard,
  packagesInPath,
  previousRetainedPoint,
  readCrashHistory,
  rollbackCrashPlugin,
} from '../src/crash-guard.js'
import { createSnapshot, establishKeys } from '../src/index.js'

const PASS = 'correct horse battery'
const PLUGIN = '@agents-anywhere/dsh-bridge-next'
const NOW = Date.parse('2026-11-30T12:00:00.000Z')

function stack(lines) {
  return ['dsh: fatal load failure: CallCancelledError: Call was cancelled', ...lines].join('\n')
}

function pluginOf(root, name, dir) {
  return { name, version: '2.0.0', dir, profile: 'web', spec: '2.0.0' }
}

async function layout(prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  const dsh = join(root, 'dsh')
  const data = join(root, 'data')
  const logs = join(root, 'logs')
  const profile = join(dsh, 'profiles', 'web')
  const dir = join(profile, 'node_modules', '@agents-anywhere', 'dsh-bridge-next')
  await mkdir(dir, { recursive: true })
  await mkdir(logs, { recursive: true })
  await writeFile(join(dir, 'package.json'), `${JSON.stringify({ name: PLUGIN, version: '2.0.0', keywords: ['dsh-plugin'] })}\n`)
  await writeFile(join(dir, 'index.js'), 'export {}\n')
  await writeFile(join(profile, 'package.json'), `${JSON.stringify({ private: true, dependencies: { [PLUGIN]: '2.0.0', 'dsh-other': '9.0.0' } }, null, 2)}\n`)
  await writeFile(join(profile, 'cordis.patch.yml'), `- id: ${PLUGIN}\n  name: ${PLUGIN}\n`)
  return { root, dsh, data, logs, profile, dir }
}

function report(at, body) {
  const stamp = at.replaceAll(':', '-').replace('.000Z', '-000Z').replace('.999Z', '-999Z')
  const iso = stamp.endsWith('Z') ? stamp : `${stamp}`
  return {
    name: `crash-${iso}-host.log`,
    text: `time: ${at}\nsource: host\nphase: running\n\n--- error ---\n${body}\n`,
  }
}

async function writeReport(logs, at, body) {
  const file = report(at, body)
  await writeFile(join(logs, file.name), file.text)
  return file.name
}

test('desktop log candidates follow the verified macOS path and mark the others derived', () => {
  const mac = crashLogCandidates({ platform: 'darwin', home: '/Users/me', env: {} })
  assert.deepEqual(mac, [{
    dir: '/Users/me/Library/Logs/DeepSeek Harness',
    kind: 'macos-cfbundle',
    verified: true,
  }])
  const win = crashLogCandidates({ platform: 'win32', home: 'C:\\Users\\me', env: { APPDATA: 'C:\\Users\\me\\AppData\\Roaming' } })
  assert.equal(win.some((item) => item.verified), false)
  assert.equal(win[0].dir, join('C:\\Users\\me\\AppData\\Roaming', '@deepseek-ai', 'dsh-desktop', 'logs'))
  const linux = crashLogCandidates({ platform: 'linux', home: '/home/me', env: {} })
  assert.equal(linux.every((item) => item.verified === false), true)
  assert.equal(linux[0].dir, join('/home/me', '.config', '@deepseek-ai', 'dsh-desktop', 'logs'))
  const explicit = crashLogCandidates({ platform: 'linux', home: '/home/me', env: {}, logDir: '/tmp/dsh-logs' })
  assert.deepEqual(explicit, [{ dir: '/tmp/dsh-logs', kind: 'explicit', verified: true }])
})

test('a third-party plugin is blamed ahead of its dependency, official frames, and UndoHaven', () => {
  const root = '/home/me/.dsh/profiles/web'
  const pluginDir = `${root}/node_modules/@agents-anywhere/dsh-bridge-next`
  const mesh = `${root}/node_modules/.pnpm/meshcall@1.0.0/node_modules/meshcall/dist/src/client.js`
  const official = `${root}/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js`
  const selfDir = `${root}/node_modules/dsh-undohaven`
  const plugins = [
    pluginOf(root, PLUGIN, pluginDir),
    pluginOf(root, 'dsh-undohaven', selfDir),
    pluginOf(root, '@deepseek-ai/dsh-app-boot', `${root}/node_modules/@deepseek-ai/dsh-app-boot`),
  ]
  assert.deepEqual(packagesInPath(mesh), ['meshcall'])
  assert.deepEqual(
    packagesInPath(`${root}/node_modules/.pnpm/@agents-anywhere+dsh-bridge-next@1.2.3/node_modules/@agents-anywhere/dsh-bridge-next/lib/index.js`),
    ['@agents-anywhere/dsh-bridge-next'],
  )
  const blamed = attributeCrash(stack([
    `    at pending.abortListener (${mesh}:406:44)`,
    `    at SyncFeed.close (${pluginDir}/lib/index.js:7475:14)`,
    `    at boot (${official}:10:1)`,
    `    at start (${selfDir}/index.js:3:1)`,
  ]), plugins)
  assert.equal(blamed.reason, 'third-party')
  assert.equal(blamed.plugin.name, PLUGIN)
  const windowsPath = 'C:\\Users\\me\\.dsh\\profiles\\web\\node_modules\\@agents-anywhere\\dsh-bridge-next\\lib\\index.js'
  const windows = attributeCrash(stack([
    `    at SyncFeed.close (${windowsPath}:7475:14)`,
  ]), [pluginOf(root, PLUGIN, 'C:\\Users\\me\\.dsh\\profiles\\web\\node_modules\\@agents-anywhere\\dsh-bridge-next')])
  assert.equal(windows.plugin.name, PLUGIN)
  const officialOnly = attributeCrash(stack([`    at boot (${official}:10:1)`]), plugins)
  assert.equal(officialOnly.plugin, null)
  assert.equal(officialOnly.reason, 'official-only')
  const selfOnly = attributeCrash(stack([`    at start (${selfDir}/index.js:3:1)`]), plugins)
  assert.equal(selfOnly.reason, 'self')
  assert.equal(selfOnly.plugin.name, 'dsh-undohaven')
  const preferThird = attributeCrash(stack([
    `    at start (${selfDir}/index.js:3:1)`,
    `    at SyncFeed.close (${pluginDir}/lib/index.js:1:1)`,
  ]), plugins)
  assert.equal(preferThird.plugin.name, PLUGIN)
})

test('the same plugin prompts at two crashes inside 24 hours and not outside it', async () => {
  const env = await layout('uh-crash-window-')
  const body = stack([`    at SyncFeed.close (${join(env.dir, 'lib', 'index.js')}:7475:14)`])
  const base = { tier: 'pro', dataDir: env.data, dshHome: env.dsh, directories: [{ dir: env.logs, verified: true }], now: NOW }
  await writeReport(env.logs, '2026-11-30T11:00:00.000Z', body)
  const once = await inspectCrashGuard(base)
  assert.equal(once.prompts.length, 0)
  assert.equal(once.reports[0].plugin, PLUGIN)
  await writeReport(env.logs, '2026-11-29T11:59:59.999Z', body)
  const outside = await inspectCrashGuard(base)
  assert.equal(outside.prompts.length, 0)
  await writeReport(env.logs, '2026-11-29T12:00:00.000Z', body)
  const twice = await inspectCrashGuard(base)
  assert.equal(twice.prompts.length, 1)
  assert.equal(twice.prompts[0].plugin, PLUGIN)
  assert.equal(twice.prompts[0].count, 2)
  assert.match(twice.prompts[0].en, /not affiliated with DeepSeek/)
  const again = await inspectCrashGuard(base)
  assert.equal(again.reports.length, 0)
  assert.equal(again.prompts.length, 1)
  const history = await readCrashHistory(env.data)
  assert.equal(history.events.filter((event) => event.plugin === PLUGIN).length, 3)
  await rm(env.root, { recursive: true, force: true })
})

test('official frames and unrelated files do not become a prompt', async () => {
  const env = await layout('uh-crash-official-')
  const official = join(env.profile, 'node_modules', '@deepseek-ai', 'dsh-app-boot', 'lib', 'index.js')
  const body = stack([`    at boot (${official}:10:1)`])
  await writeReport(env.logs, '2026-11-30T10:00:00.000Z', body)
  await writeReport(env.logs, '2026-11-30T11:00:00.000Z', body)
  await writeFile(join(env.logs, 'crash.dmp'), 'minidump')
  await writeFile(join(env.logs, 'notes.log'), body)
  const result = await inspectCrashGuard({
    tier: 'pro',
    dataDir: env.data,
    dshHome: env.dsh,
    directories: [{ dir: env.logs, verified: true }],
    now: NOW,
  })
  assert.equal(result.prompts.length, 0)
  assert.equal(result.reports.every((report) => report.plugin === null), true)
  assert.equal(result.reports.length, 2)
  await rm(env.root, { recursive: true, force: true })
})

test('a crash file is not consumed until a plugin list exists, and symlinks are ignored', async () => {
  const env = await layout('uh-crash-later-')
  const body = stack([`    at SyncFeed.close (${join(env.dir, 'lib', 'index.js')}:1:1)`])
  const name = await writeReport(env.logs, '2026-11-30T11:00:00.000Z', body)
  const outside = join(env.root, 'secret.log')
  await writeFile(outside, body)
  await symlink(outside, join(env.logs, 'crash-2026-11-30T11-30-00-000Z-host.log'))
  const waiting = await inspectCrashGuard({
    tier: 'pro',
    dataDir: env.data,
    dshHome: env.dsh,
    plugins: [],
    directories: [{ dir: env.logs, verified: true }],
    now: NOW,
  })
  assert.equal(waiting.reports[0].plugin, null)
  assert.equal((await readCrashHistory(env.data)).seen.length, 0)
  const found = await inspectCrashGuard({
    tier: 'pro',
    dataDir: env.data,
    dshHome: env.dsh,
    directories: [{ dir: env.logs, verified: true }],
    now: NOW,
  })
  assert.equal(found.reports.length, 1)
  assert.equal(found.reports[0].id, name)
  assert.equal(found.reports[0].plugin, PLUGIN)
  await rm(env.root, { recursive: true, force: true })
})

test('disable writes the existing patch flag and rollback restores the retained spec', async () => {
  const env = await layout('uh-crash-act-')
  const body = stack([`    at SyncFeed.close (${join(env.dir, 'lib', 'index.js')}:1:1)`])
  const { dek } = await establishKeys(env.data, PASS)
  const pkgPath = join(env.profile, 'package.json')
  const initial = JSON.parse(await readFile(pkgPath, 'utf8'))
  initial.dependencies[PLUGIN] = '1.0.0'
  await writeFile(pkgPath, `${JSON.stringify(initial, null, 2)}\n`)
  await createSnapshot({ dataDir: env.data, dshHome: env.dsh, dek, kind: 'manual' })
  initial.dependencies[PLUGIN] = '2.0.0'
  await writeFile(pkgPath, `${JSON.stringify(initial, null, 2)}\n`)
  await createSnapshot({ dataDir: env.data, dshHome: env.dsh, dek, kind: 'manual' })
  await writeReport(env.logs, '2026-11-30T10:00:00.000Z', body)
  await writeReport(env.logs, '2026-11-30T11:00:00.000Z', body)
  const seen = await inspectCrashGuard({
    tier: 'pro',
    dataDir: env.data,
    dshHome: env.dsh,
    directories: [{ dir: env.logs, verified: true }],
    now: NOW,
  })
  assert.equal(seen.prompts[0].rollback.version, '1.0.0')
  const disabled = await disableCrashPlugin({ tier: 'pro', dataDir: env.data, dshHome: env.dsh, name: PLUGIN })
  assert.deepEqual(disabled.profiles, ['web'])
  assert.match(await readFile(join(env.profile, 'cordis.patch.yml'), 'utf8'), /disabled: true/)
  const rolled = await rollbackCrashPlugin({
    tier: 'pro',
    dataDir: env.data,
    name: PLUGIN,
    applyPlugin: async ({ id }) => {
      const { readSnapshotRecord } = await import('../src/store.js')
      const { restoreOnePlugin } = await import('../src/plugins.js')
      const record = await readSnapshotRecord(env.data, id)
      return { changed: await restoreOnePlugin(env.dsh, record.plugins, PLUGIN) }
    },
  })
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
  assert.equal(pkg.dependencies[PLUGIN], '1.0.0')
  assert.equal(pkg.dependencies['dsh-other'], '9.0.0')
  assert.equal(rolled.point.version, '1.0.0')
  await rm(env.root, { recursive: true, force: true })
})

test('free tier exits pro_required before disable, rollback, or attribution', async () => {
  const env = await layout('uh-crash-free-')
  const required = crashProRequired()
  assert.equal(required.code, 'pro_required')
  assert.equal(required.exitCode, 4)
  for (const run of [
    () => inspectCrashGuard({ tier: 'free', dataDir: env.data, dshHome: env.dsh, directories: [{ dir: env.logs }] }),
    () => disableCrashPlugin({ tier: 'free', dataDir: env.data, dshHome: env.dsh, name: PLUGIN }),
    () => rollbackCrashPlugin({ tier: 'free', dataDir: env.data, dshHome: env.dsh, name: PLUGIN }),
  ]) {
    await assert.rejects(run, (error) => error.code === 'pro_required' && error.exitCode === 4)
  }
  assert.equal(previousRetainedPoint({ snapshotId: 'new', pinnedId: 'old', history: [{ snapshotId: 'old', version: '1.0.0' }] }).snapshotId, 'old')
  assert.equal(previousRetainedPoint({ snapshotId: 'only', history: [{ snapshotId: 'only', version: '2.0.0' }] }), null)
  const logs = []
  const original = console.error
  console.error = (line) => logs.push(String(line))
  try {
    const code = await main(['node', 'undohaven', 'guard', 'crash', '--dsh-home', env.dsh, '--data-dir', env.data, '--json'])
    assert.equal(code, 4)
  } finally {
    console.error = original
  }
  const body = JSON.parse(logs.at(-1))
  assert.equal(body.code, 'pro_required')
  assert.match(body.en, /Pro feature/)
  await rm(env.root, { recursive: true, force: true })
})
