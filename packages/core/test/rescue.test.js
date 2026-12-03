import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { main } from '../../cli/src/main.js'
import { establishKeys } from '../src/index.js'
import { rescueDisable, undoStartupRepair } from '../src/startup-doctor.js'
import { rescueScan } from '../src/doctor-compat.js'

const PASS = 'correct horse battery'
const HOST = '0.2.2-rc.5'
const MARK = 'RESCUE_PATCH_MARKER_4e1'
const LOG = [
  'dsh: startup failed: 2 required plugins did not activate',
  '',
  'Failed plugins (2):',
  '  tool-registry-native (required)',
  '    Package: @deepseek-ai/dsh-tool-registry-native',
  '  tool-registry-ptc (required)',
  '    Package: @deepseek-ai/dsh-tool-registry-ptc',
  "dsh: fatal uncaught exception: [Error: EPERM: operation not permitted, open 'C:/Users/someone/.dsh/profiles/desktop/node_modules/dsh-pet/downloads/voice.tar.bz2']",
].join('\n')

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

async function fixture(version = HOST) {
  const root = await mkdtemp(join(tmpdir(), 'uh-rescue-scan-'))
  const dsh = join(root, 'dsh')
  const data = join(root, 'data')
  const profile = join(dsh, 'profiles', 'desktop')
  await mkdir(join(dsh, 'logs'), { recursive: true })
  await writeJson(join(profile, 'package.json'), {
    private: true,
    dependencies: { 'dsh-pet': '1.2.0' },
  })
  await writeJson(join(profile, 'node_modules', 'dsh-pet', 'package.json'), {
    name: 'dsh-pet',
    version: '1.2.0',
    dependencies: { '@deepseek-ai/dsh-tools': version },
  })
  await writeJson(join(profile, 'node_modules', '@deepseek-ai', 'dsh-tools', 'package.json'), {
    name: '@deepseek-ai/dsh-tools',
    version,
  })
  await writeFile(join(profile, 'cordis.patch.yml'), `# ${MARK}\n- id: dsh-pet\n  name: dsh-pet\n`)
  await writeFile(join(dsh, 'logs', 'startup.log'), LOG)
  const runtime = join(root, 'desktop-runtime.json')
  await writeJson(runtime, { release: { version: HOST } })
  return { root, dsh, data, profile, runtime }
}

function opts(fx) {
  return { env: env(), shipped: HOST, platform: 'win32' }
}

test('rescue names the suspect and the required plugins without writing', async () => {
  const fx = await fixture()
  const patch = await readFile(join(fx.profile, 'cordis.patch.yml'))
  const report = await rescueScan(fx.dsh, opts(fx))
  assert.deepEqual(await readFile(join(fx.profile, 'cordis.patch.yml')), patch)
  const dep = report.findings.find((item) => item.code === 'host_package_dependency')
  assert.equal(dep.detail.plugin, 'dsh-pet')
  assert.deepEqual(dep.detail.deps, ['@deepseek-ai/dsh-tools'])
  assert.equal(dep.repairable, false)
  const required = report.findings.find((item) => item.code === 'required_plugins_inactive')
  assert.equal(required.quote, 'startup failed: 2 required plugins did not activate')
  assert.equal(required.detail.count, 2)
  assert.deepEqual(required.detail.named, ['tool-registry-native', 'tool-registry-ptc'])
  assert.deepEqual(required.detail.suspects, ['dsh-pet'])
  assert.equal(required.url, 'https://github.com/deepseek-ai/deepseek-harness/discussions/14671')
  const fatal = report.findings.find((item) => item.code === 'plugin_io_fatal')
  assert.equal(fatal.detail.plugin, 'dsh-pet')
  assert.equal(fatal.quote, 'EPERM: operation not permitted, open')
  assert.equal(report.findings.some((item) => JSON.stringify(item).includes('someone')), false)
  await rm(fx.root, { recursive: true, force: true })
})

test('a healthy host still flags a plugin that depends on a host package', async () => {
  const fx = await fixture(HOST)
  await writeFile(join(fx.dsh, 'logs', 'startup.log'), 'ready\n')
  const report = await rescueScan(fx.dsh, opts(fx))
  const dep = report.findings.find((item) => item.code === 'host_package_dependency')
  assert.equal(dep.level, 'warn')
  assert.equal(dep.repairable, false)
  assert.equal(report.findings.some((item) => item.code === 'required_plugins_inactive'), false)
  const { dek } = await establishKeys(fx.data, PASS)
  const disabled = await rescueDisable({ ...opts(fx), tier: 'pro', dek, dshHome: fx.dsh, dataDir: fx.data })
  assert.equal(disabled.repaired, false)
  assert.match(await readFile(join(fx.profile, 'cordis.patch.yml'), 'utf8'), new RegExp(MARK))
  assert.equal((await readFile(join(fx.profile, 'cordis.patch.yml'), 'utf8')).includes('disabled:'), false)
  await rm(fx.root, { recursive: true, force: true })
})

test('pro disable snapshots, turns the suspect row off, and undo restores it without dsh', async () => {
  const fx = await fixture('0.2.2-rc.1')
  const original = await readFile(join(fx.profile, 'cordis.patch.yml'))
  const tools = await readFile(join(fx.profile, 'node_modules', '@deepseek-ai', 'dsh-tools', 'package.json'))
  const before = await rescueScan(fx.dsh, opts(fx))
  assert.equal(before.findings.find((item) => item.code === 'host_package_dependency').repairable, true)
  assert.ok(before.findings.some((item) => item.code === 'shadowed_official' && item.detail.name === '@deepseek-ai/dsh-tools'))
  await assert.rejects(
    () => rescueDisable({ ...opts(fx), tier: 'free', dshHome: fx.dsh, dataDir: fx.data }),
    /Pro/,
  )
  assert.deepEqual(await readFile(join(fx.profile, 'cordis.patch.yml')), original)
  const { dek } = await establishKeys(fx.data, PASS)
  const result = await rescueDisable({ ...opts(fx), tier: 'pro', dek, dshHome: fx.dsh, dataDir: fx.data })
  assert.equal(result.repaired, true)
  assert.match(result.snapshotId, /^snap_/)
  assert.deepEqual(result.actions[0].ids, ['dsh-pet'])
  const patch = await readFile(join(fx.profile, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /id: dsh-pet\n {2}disabled: true/)
  assert.deepEqual(await readFile(join(fx.profile, 'node_modules', '@deepseek-ai', 'dsh-tools', 'package.json')), tools)
  const stored = await readFile(join(fx.data, 'snapshots', `${result.snapshotId}.json`), 'utf8')
  assert.equal(stored.includes(MARK), false)
  const undone = await undoStartupRepair({ tier: 'pro', dek, dshHome: fx.dsh, dataDir: fx.data, env: env() })
  assert.equal(undone.snapshotId, result.snapshotId)
  assert.deepEqual(await readFile(join(fx.profile, 'cordis.patch.yml')), original)
  await rm(fx.root, { recursive: true, force: true })
})

test('the rescue command stays read-only without a license', async () => {
  const fx = await fixture('0.2.2-rc.1')
  const original = await readFile(join(fx.profile, 'cordis.patch.yml'))
  const logs = []
  const errors = []
  const originalLog = console.log
  const originalErr = console.error
  console.log = (line) => logs.push(String(line))
  console.error = (line) => errors.push(String(line))
  const previous = process.env
  process.env = env()
  let scan = 0
  let disable = 0
  try {
    scan = await main(['node', 'undohaven', 'rescue', '--dsh-home', fx.dsh, '--data-dir', fx.data, '--runtime', fx.runtime, '--json'])
    disable = await main(['node', 'undohaven', 'rescue', 'disable', '--dsh-home', fx.dsh, '--data-dir', fx.data, '--json'])
  } finally {
    console.log = originalLog
    console.error = originalErr
    process.env = previous
  }
  assert.equal(scan, 1)
  assert.equal(disable, 4)
  const report = JSON.parse(logs[0])
  assert.equal(report.mode, 'read-only')
  assert.ok(report.findings.some((item) => item.code === 'required_plugins_inactive'))
  assert.match(errors.join('\n'), /pro_required/)
  assert.deepEqual(await readFile(join(fx.profile, 'cordis.patch.yml')), original)
  await rm(fx.root, { recursive: true, force: true })
})
