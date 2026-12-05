import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { establishKeys } from '../src/index.js'
import { repairStartup, startupCheckup } from '../src/startup-doctor.js'

const PASS = 'correct horse battery'
const HOST = '0.2.2-rc.5'
const STALE = '0.2.2-alpha.2'
const BUNDLE = '@deepseek-ai/dsh-cua-bundle'
const CUA = '@deepseek-ai/dsh-cua'
const STORAGE = '@deepseek-ai/dsh-storage-domain'
const LOG_MARK = 'SHADOW_LOG_MARKER_9c2'
const TOOLS_SOURCE = "export function boot(){ registerToolExecutor('x'); document.querySelector('[data-slot=toolbar]') }\n"

function env() {
  return {
    PATH: process.env.PATH || '',
    HOME: process.env.HOME || tmpdir(),
    UNDOHAVEN_ASSUME_DSH_STOPPED: '1',
  }
}

async function writeJson(file, value) {
  await mkdir(join(file, '..'), { recursive: true })
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`)
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'uh-shadow-'))
  const dsh = join(root, 'dsh')
  const data = join(root, 'data')
  const profile = join(dsh, 'profiles', 'desktop')
  const nm = join(profile, 'node_modules')
  await mkdir(join(dsh, 'logs'), { recursive: true })
  await writeJson(join(profile, 'package.json'), {
    private: true,
    dependencies: {
      [BUNDLE]: STALE,
      'dsh-old-tools': '1.0.0',
    },
  })
  await writeJson(join(nm, '@deepseek-ai', 'dsh-cua-bundle', 'package.json'), {
    name: BUNDLE,
    version: STALE,
    os: ['darwin'],
    dependencies: { [CUA]: STALE },
  })
  await writeJson(join(nm, '@deepseek-ai', 'dsh-cua', 'package.json'), {
    name: CUA,
    version: STALE,
    dependencies: { [STORAGE]: STALE },
  })
  await writeJson(join(nm, '@deepseek-ai', 'dsh-storage-domain', 'package.json'), {
    name: STORAGE,
    version: STALE,
    peerDependencies: { '@deepseek-ai/dsh-storage': STALE },
  })
  const tools = join(nm, 'dsh-old-tools')
  await writeJson(join(tools, 'package.json'), {
    name: 'dsh-old-tools',
    version: '1.0.0',
    peerDependencies: { '@deepseek-ai/dsh': '0.2.2-rc.5' },
  })
  await writeFile(join(tools, 'index.js'), TOOLS_SOURCE)
  await writeFile(join(dsh, 'logs', 'startup.log'), [
    'dsh: warning: 6 entries did not activate',
    'session-projection-cache: pending (waiting for service: storageDomain)',
    `dsh: disabling profile plugin row "storage-domain": ${LOG_MARK}`,
  ].join('\n'))
  const runtime = join(root, 'desktop-runtime.json')
  await writeJson(runtime, { release: { version: HOST } })
  return { root, dsh, data, profile, runtime, tools }
}

function opts(fx, extra = {}) {
  return {
    env: env(),
    runtimeFile: fx.runtime,
    platform: 'win32',
    install: false,
    restoreConfig: false,
    ...extra,
  }
}

test('a free checkup names the bundle that shadowed an official package and does not write', async () => {
  const fx = await fixture()
  const beforePkg = await readFile(join(fx.profile, 'package.json'))
  const beforeTools = await readFile(join(fx.tools, 'index.js'))
  const report = await startupCheckup(fx.dsh, opts(fx))
  assert.deepEqual(await readFile(join(fx.profile, 'package.json')), beforePkg)
  assert.deepEqual(await readFile(join(fx.tools, 'index.js')), beforeTools)
  const shadow = report.findings.find((item) => item.code === 'shadowed_official' && item.detail.name === STORAGE)
  assert.ok(shadow)
  assert.equal(shadow.repairable, true)
  assert.equal(shadow.detail.version, STALE)
  assert.equal(shadow.detail.host, HOST)
  assert.equal(shadow.detail.remove, BUNDLE)
  assert.equal(shadow.detail.command, `dsh plugin --profile desktop remove ${BUNDLE}`)
  assert.deepEqual(shadow.detail.chain, [BUNDLE, CUA, STORAGE])
  assert.equal(shadow.quote, 'waiting for service: storageDomain')
  assert.match(shadow.en, /active Service "workspaceController" is unavailable/)
  assert.match(shadow.en, /waiting for skills/)
  assert.equal(shadow.url, 'https://github.com/deepseek-ai/deepseek-harness/discussions/14486')
  assert.match(shadow.en, /not-removable/)
  assert.match(shadow.en, /14924/)
  assert.match(shadow.en, /still on disk/)
  const platform = report.findings.find((item) => item.code === 'unsupported_bundle_platform')
  assert.match(platform.quote, /UnsupportedBundlePlatformError: Bundle supports Host platforms darwin; the DSH Host is running win32/)
  assert.equal(platform.detail.official, true)
  assert.match(platform.en, /preflight/)
  const hint = report.findings.find((item) => item.code === 'upgrade_hint' && item.detail.name === 'dsh-old-tools')
  assert.equal(hint.repairable, false)
  assert.ok(hint.detail.reasons.some((reason) => reason.startsWith('peer-pin:')))
  assert.ok(hint.detail.reasons.includes('tool-executor'))
  assert.ok(hint.detail.reasons.includes('ui-slots-dom'))
  assert.equal(hint.url, 'https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.3')
  assert.match(hint.en, /14497/)
  const log = report.findings.find((item) => item.code === 'startup_log')
  assert.match(log.quote, /did not activate/)
  assert.match(log.quote, /waiting for service: storageDomain/)
  await rm(fx.root, { recursive: true, force: true })
})

test('without the official dsh binary, repair force-removes the replaced host packages', async () => {
  const fx = await fixture()
  const storagePath = join(fx.profile, 'node_modules', '@deepseek-ai', 'dsh-storage-domain', 'package.json')
  const before = await readFile(storagePath)
  const originalPkg = await readFile(join(fx.profile, 'package.json'))
  const session = join(fx.dsh, 'sessions', 'ws', 'sess-keep', 'session.v4.jsonl.zstd')
  await mkdir(join(session, '..'), { recursive: true })
  await writeFile(session, Buffer.from('session-bytes'))
  const { dek } = await establishKeys(fx.data, PASS)
  const result = await repairStartup({
    ...opts(fx),
    tier: 'pro',
    dek,
    dshHome: fx.dsh,
    dataDir: fx.data,
  })
  assert.equal(result.repaired, true)
  const removal = result.actions.find((item) => item.action === 'force_remove_bundle')
  assert.equal(removal.removed, true)
  assert.equal(removal.reason, 'dsh-missing')
  assert.equal(removal.bundle, BUNDLE)
  assert.equal(removal.command, `dsh plugin --profile desktop remove ${BUNDLE}`)
  assert.ok(removal.moved.includes(STORAGE))
  await assert.rejects(() => readFile(storagePath), { code: 'ENOENT' })
  const pkg = JSON.parse(await readFile(join(fx.profile, 'package.json'), 'utf8'))
  assert.equal(pkg.dependencies[BUNDLE], undefined)
  assert.equal(pkg.dependencies['dsh-old-tools'], '1.0.0')
  assert.equal(await readFile(join(fx.tools, 'index.js'), 'utf8'), TOOLS_SOURCE)
  assert.equal(await readFile(session, 'utf8'), 'session-bytes')
  const after = await startupCheckup(fx.dsh, opts(fx))
  assert.equal(after.findings.some((item) => item.code === 'shadowed_official'), false)
  const undone = await undoStartupRepairSafe(fx, dek)
  assert.equal(undone.snapshotId, result.snapshotId)
  assert.deepEqual(await readFile(storagePath), before)
  assert.deepEqual(await readFile(join(fx.profile, 'package.json')), originalPkg)
  await rm(fx.root, { recursive: true, force: true })
})

test('pro repair snapshots startup logs, removes the bundle, and undo puts it back', async () => {
  const fx = await fixture()
  const storagePath = join(fx.profile, 'node_modules', '@deepseek-ai', 'dsh-storage-domain', 'package.json')
  const originalStorage = await readFile(storagePath)
  const originalPkg = await readFile(join(fx.profile, 'package.json'))
  const { dek } = await establishKeys(fx.data, PASS)
  const calls = []
  const result = await repairStartup({
    ...opts(fx),
    tier: 'pro',
    dek,
    dshHome: fx.dsh,
    dataDir: fx.data,
    removeBundle: async (info) => {
      calls.push(info.command)
      const pkgPath = join(fx.profile, 'package.json')
      const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
      delete pkg.dependencies[info.bundle]
      await writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)
      await rm(join(fx.profile, 'node_modules', '@deepseek-ai'), { recursive: true })
      return { removed: true }
    },
  })
  assert.deepEqual(calls, [`dsh plugin --profile desktop remove ${BUNDLE}`])
  assert.equal(result.actions.filter((item) => item.action === 'remove_bundle').length, 1)
  await assert.rejects(() => readFile(storagePath), { code: 'ENOENT' })
  const pkg = JSON.parse(await readFile(join(fx.profile, 'package.json'), 'utf8'))
  assert.equal(pkg.dependencies[BUNDLE], undefined)
  assert.equal(await readFile(join(fx.tools, 'index.js'), 'utf8'), TOOLS_SOURCE)
  const stored = await readFile(join(fx.data, 'snapshots', `${result.snapshotId}.json`), 'utf8')
  assert.equal(stored.includes(LOG_MARK), false)
  const after = await startupCheckup(fx.dsh, opts(fx))
  assert.equal(after.findings.some((item) => item.code === 'shadowed_official'), false)
  assert.ok(after.findings.some((item) => item.code === 'upgrade_hint'))
  const undone = await undoStartupRepairSafe(fx, dek)
  assert.deepEqual(await readFile(storagePath), originalStorage)
  assert.deepEqual(await readFile(join(fx.profile, 'package.json')), originalPkg)
  assert.match(await readFile(join(fx.dsh, 'logs', 'startup.log'), 'utf8'), new RegExp(LOG_MARK))
  assert.equal(undone.snapshotId, result.snapshotId)
  const again = await startupCheckup(fx.dsh, opts(fx))
  assert.ok(again.findings.some((item) => item.code === 'shadowed_official' && item.detail.name === STORAGE))
  await rm(fx.root, { recursive: true, force: true })
})

async function undoStartupRepairSafe(fx, dek) {
  const { undoStartupRepair } = await import('../src/startup-doctor.js')
  return undoStartupRepair({
    tier: 'pro',
    dek,
    dshHome: fx.dsh,
    dataDir: fx.data,
    env: env(),
  })
}
