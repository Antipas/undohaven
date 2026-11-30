import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { main } from '../../cli/src/main.js'
import { generateDek } from '../src/crypto.js'
import { collectPluginState } from '../src/plugins.js'
import {
  PLUGIN_LIST_FILE,
  loadPluginList,
  pluginLoss,
  restorePreUpdateList,
  snapshotPluginList,
  updatePluginsOneByOne,
} from '../src/plugin-list.js'

const SIDEBAR = 'dsh-plugin-better-sidebar'
const MODLENS = 'dsh-plugin-modlens'
const OTHER = 'dsh-plugin-other'
const PAUSED = 'dsh-plugin-paused'
const KEPT = 'dsh-plugin-kept'

function patch(rows) {
  return `${rows.map((row) => `- id: ${row.id}\n  name: ${row.name}\n  disabled: ${row.disabled}`).join('\n')}\n`
}

function disabledOf(text, id) {
  const match = new RegExp(`- id: ${id}\\n  name: [^\\n]+\\n  disabled: (true|false)`).exec(text)
  return match ? match[1] === 'true' : null
}

async function writeProfile(dir, bundles, dependencies, rows) {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'package.json'), `${JSON.stringify({
    private: true,
    dependencies,
    dsh: { profile: { bundles } },
  }, null, 2)}\n`)
  await writeFile(join(dir, 'cordis.patch.yml'), patch(rows))
}

async function readPkg(dir) {
  return JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
}

const WEB_ROWS = [
  { id: 'better-sidebar', name: SIDEBAR, disabled: false },
  { id: 'modlens', name: MODLENS, disabled: false },
  { id: 'other', name: OTHER, disabled: false },
  { id: 'paused', name: PAUSED, disabled: true },
]

function webDeps() {
  return {
    [SIDEBAR]: '1.4.0',
    [MODLENS]: '2.1.0',
    [OTHER]: '0.3.0',
    [PAUSED]: '0.1.0',
  }
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'plugin-list-'))
  const dsh = join(root, 'dsh')
  const data = join(root, 'data')
  const web = join(dsh, 'profiles', 'web')
  const desktop = join(dsh, 'profiles', 'desktop')
  await writeProfile(web, [SIDEBAR, MODLENS, OTHER, PAUSED], webDeps(), WEB_ROWS)
  await writeProfile(
    desktop,
    ['dsh-plugin-desktop-only'],
    { 'dsh-plugin-desktop-only': '5.0.0' },
    [{ id: 'desktop-only', name: 'dsh-plugin-desktop-only', disabled: false }],
  )
  await mkdir(data, { recursive: true })
  return { root, dsh, data, web, desktop, dek: generateDek() }
}

test('pluginLoss detects a bundle that left the list and a row that became disabled', () => {
  const saved = {
    profiles: {
      web: {
        dependencies: { a: '1.0.0', b: '1.0.0' },
        bundles: ['a', 'b'],
        rows: [
          { id: 'a', name: 'a', disabled: null },
          { id: 'b', name: 'b', disabled: false },
        ],
      },
    },
  }
  const current = {
    profiles: {
      web: {
        dependencies: { b: '1.0.0' },
        bundles: ['b'],
        rows: [
          { id: 'a', name: 'a', disabled: true },
          { id: 'b', name: 'b', disabled: true },
        ],
      },
    },
  }
  const loss = pluginLoss(saved, current)
  assert.deepEqual(loss.profiles.web.missingBundles, ['a'])
  assert.deepEqual(loss.profiles.web.newlyDisabled.map((row) => row.id), ['a', 'b'])
  assert.deepEqual(loss.profiles.web.missingDeps, ['a'])
  assert.equal(loss.lost, true)
})

test('snapshot is sealed before a one-at-a-time update, then a dropped or disabled plugin is written back', async () => {
  const fx = await fixture()
  const calls = []
  try {
    const result = await updatePluginsOneByOne({
      tier: 'pro',
      dek: fx.dek,
      dataDir: fx.data,
      dshHome: fx.dsh,
      profile: 'web',
      updateOne: async (target) => {
        assert.equal(typeof target.name, 'string')
        assert.equal(Array.isArray(target), false)
        calls.push(target.name)
        if (calls.length === 1) {
          const raw = await readFile(join(fx.data, PLUGIN_LIST_FILE), 'utf8')
          const record = JSON.parse(raw)
          assert.equal(record.kind, 'pre-update')
          assert.equal(record.profiles, undefined)
          assert.equal(raw.includes(SIDEBAR), false)
          assert.equal(raw.includes('1.4.0'), false)
          assert.equal((await stat(join(fx.data, PLUGIN_LIST_FILE))).mode & 0o777, 0o600)
          const saved = await loadPluginList(fx.data, fx.dek)
          assert.deepEqual(saved.profiles.web.bundles, [SIDEBAR, MODLENS, OTHER, PAUSED])
          assert.equal(saved.profiles.web.rows.find((row) => row.id === 'modlens').disabled, false)
          assert.equal(saved.profiles.web.rows.find((row) => row.id === 'paused').disabled, true)
        }
        const pkg = await readPkg(fx.web)
        if (target.name === MODLENS) {
          assert.ok(pkg.dsh.profile.bundles.includes(SIDEBAR), 'the previous plugin is restored before the next update starts')
        }
        if (target.name === SIDEBAR) {
          pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter((name) => name !== SIDEBAR)
          delete pkg.dependencies[SIDEBAR]
          await writeFile(join(fx.web, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`)
          const text = await readFile(join(fx.web, 'cordis.patch.yml'), 'utf8')
          await writeFile(join(fx.web, 'cordis.patch.yml'), text.replace('id: better-sidebar\n  name: dsh-plugin-better-sidebar\n  disabled: false', 'id: better-sidebar\n  name: dsh-plugin-better-sidebar\n  disabled: true'))
          return { ok: false, code: 1, stderr: 'Error: bundle-in-use' }
        }
        if (target.name === MODLENS) {
          pkg.dependencies[MODLENS] = '2.2.0'
          await writeFile(join(fx.web, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`)
          const text = await readFile(join(fx.web, 'cordis.patch.yml'), 'utf8')
          await writeFile(join(fx.web, 'cordis.patch.yml'), text.replace('id: modlens\n  name: dsh-plugin-modlens\n  disabled: false', 'id: modlens\n  name: dsh-plugin-modlens\n  disabled: true'))
          return { ok: false, stderr: 'bundle-in-use while enabling modlens' }
        }
        if (target.name === OTHER) {
          pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter((name) => name !== SIDEBAR)
          await writeFile(join(fx.web, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`)
          return { ok: true }
        }
        return { ok: true }
      },
    })
    assert.deepEqual(calls, [SIDEBAR, MODLENS, OTHER, PAUSED])
    assert.equal(result.ok, false)
    assert.equal(result.results[0].code, 'bundle_in_use')
    assert.equal(result.results[1].code, 'bundle_in_use')
    assert.equal(result.results[2].ok, true)
    const pkg = await readPkg(fx.web)
    assert.ok(pkg.dsh.profile.bundles.includes(SIDEBAR))
    assert.ok(pkg.dsh.profile.bundles.includes(MODLENS))
    assert.equal(pkg.dependencies[SIDEBAR], '1.4.0')
    assert.equal(pkg.dependencies[MODLENS], '2.2.0')
    const text = await readFile(join(fx.web, 'cordis.patch.yml'), 'utf8')
    assert.equal(disabledOf(text, 'better-sidebar'), false)
    assert.equal(disabledOf(text, 'modlens'), false)
    assert.equal(disabledOf(text, 'paused'), true)
    const desktop = await readPkg(fx.desktop)
    assert.deepEqual(desktop.dsh.profile.bundles, ['dsh-plugin-desktop-only'])
    assert.equal(calls.includes('dsh-plugin-desktop-only'), false)
  } finally {
    await rm(fx.root, { recursive: true, force: true })
  }
})

test('the default updater runs dsh once per plugin and still continues after bundle-in-use', async () => {
  const fx = await fixture()
  const calls = []
  try {
    const result = await updatePluginsOneByOne({
      tier: 'pro',
      dek: fx.dek,
      dataDir: fx.data,
      dshHome: fx.dsh,
      profile: 'web',
      plugins: [SIDEBAR, MODLENS],
      spawn(command, args, options) {
        assert.equal(command, 'dsh')
        assert.equal(options.shell, false)
        assert.deepEqual(args.slice(0, 4), ['plugin', '--profile', 'web', 'update'])
        assert.equal(args.length, 5)
        calls.push(args[4])
        const child = new EventEmitter()
        child.stdout = new EventEmitter()
        child.stderr = new EventEmitter()
        const failed = args[4] === SIDEBAR
        queueMicrotask(() => {
          if (failed) child.stderr.emit('data', 'bundle-in-use')
          child.emit('close', failed ? 1 : 0)
        })
        return child
      },
    })
    assert.deepEqual(calls, [SIDEBAR, MODLENS])
    assert.equal(result.results[0].ok, false)
    assert.equal(result.results[0].code, 'bundle_in_use')
    assert.equal(result.results[1].ok, true)
    assert.equal(result.targets.length, 2)
  } finally {
    await rm(fx.root, { recursive: true, force: true })
  }
})

test('restorePreUpdateList puts the whole list and enabled flags back without rolling versions', async () => {
  const fx = await fixture()
  try {
    const saved = await snapshotPluginList({ dek: fx.dek, dataDir: fx.data, dshHome: fx.dsh })
    assert.equal(saved.profiles.web.rows.find((row) => row.id === 'paused').disabled, true)
    const pkg = await readPkg(fx.web)
    pkg.dependencies[MODLENS] = '9.9.9'
    delete pkg.dependencies[SIDEBAR]
    pkg.dsh.profile.bundles = [MODLENS, OTHER, KEPT]
    await writeFile(join(fx.web, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`)
    const text = await readFile(join(fx.web, 'cordis.patch.yml'), 'utf8')
    const dropped = text
      .replace(/- id: better-sidebar\n  name: dsh-plugin-better-sidebar\n  disabled: false\n/, '')
      .replace('id: modlens\n  name: dsh-plugin-modlens\n  disabled: false', 'id: modlens\n  name: dsh-plugin-modlens\n  disabled: true')
      .replace('id: paused\n  name: dsh-plugin-paused\n  disabled: true', 'id: paused\n  name: dsh-plugin-paused\n  disabled: false')
    await writeFile(join(fx.web, 'cordis.patch.yml'), dropped)
    const loss = pluginLoss(saved, await collectPluginState(fx.dsh))
    assert.ok(loss.profiles.web.missingBundles.includes(SIDEBAR))
    assert.ok(loss.profiles.web.missingBundles.includes(PAUSED))
    assert.ok(loss.profiles.web.newlyDisabled.some((row) => row.id === 'modlens'))
    const restored = await restorePreUpdateList({ tier: 'pro', dek: fx.dek, dataDir: fx.data, dshHome: fx.dsh })
    assert.equal(restored.capturedAt, saved.capturedAt)
    const next = await readPkg(fx.web)
    assert.deepEqual(next.dsh.profile.bundles, [SIDEBAR, MODLENS, OTHER, PAUSED, KEPT])
    assert.equal(next.dependencies[SIDEBAR], '1.4.0')
    assert.equal(next.dependencies[MODLENS], '9.9.9')
    const yaml = await readFile(join(fx.web, 'cordis.patch.yml'), 'utf8')
    assert.equal(disabledOf(yaml, 'better-sidebar'), false)
    assert.equal(disabledOf(yaml, 'modlens'), false)
    assert.equal(disabledOf(yaml, 'paused'), true)
    const desktop = await readPkg(fx.desktop)
    assert.deepEqual(desktop.dsh.profile.bundles, ['dsh-plugin-desktop-only'])
  } finally {
    await rm(fx.root, { recursive: true, force: true })
  }
})

test('a free tier and a bad plugin name do not update or replace the saved list', async () => {
  const fx = await fixture()
  try {
    let called = false
    await assert.rejects(
      () => updatePluginsOneByOne({
        tier: 'free',
        dek: fx.dek,
        dataDir: fx.data,
        dshHome: fx.dsh,
        updateOne: async () => { called = true },
      }),
      (error) => error.code === 'pro_required',
    )
    assert.equal(called, false)
    await assert.rejects(() => readFile(join(fx.data, PLUGIN_LIST_FILE), 'utf8'), (error) => error.code === 'ENOENT')
    await updatePluginsOneByOne({
      tier: 'pro',
      dek: fx.dek,
      dataDir: fx.data,
      dshHome: fx.dsh,
      profile: 'web',
      plugins: [OTHER],
      updateOne: async () => ({ ok: true }),
    })
    const first = await readFile(join(fx.data, PLUGIN_LIST_FILE), 'utf8')
    await assert.rejects(
      () => updatePluginsOneByOne({
        tier: 'pro',
        dek: fx.dek,
        dataDir: fx.data,
        dshHome: fx.dsh,
        plugins: ['not-installed'],
        updateOne: async () => { called = true },
      }),
      (error) => error.code === 'need_plugin',
    )
    assert.equal(called, false)
    assert.equal(await readFile(join(fx.data, PLUGIN_LIST_FILE), 'utf8'), first)
    await mkdir(join(fx.dsh, 'profiles', 'empty'), { recursive: true })
    await writeFile(join(fx.dsh, 'profiles', 'empty', 'package.json'), `${JSON.stringify({ private: true, dependencies: {} }, null, 2)}\n`)
    const empty = await updatePluginsOneByOne({
      tier: 'pro',
      dek: fx.dek,
      dataDir: fx.data,
      dshHome: fx.dsh,
      profile: 'empty',
      updateOne: async () => { called = true },
    })
    assert.equal(empty.ok, true)
    assert.equal(empty.targets.length, 0)
    assert.equal(called, false)
    assert.equal(await readFile(join(fx.data, PLUGIN_LIST_FILE), 'utf8'), first)
  } finally {
    await rm(fx.root, { recursive: true, force: true })
  }
})

test('plugins update and guard plugins restore require Pro and the help text names the commands', async () => {
  const fx = await fixture()
  const logs = []
  const errors = []
  const log = console.log
  const error = console.error
  console.log = (...args) => logs.push(args.map(String).join(' '))
  console.error = (...args) => errors.push(args.map(String).join(' '))
  try {
    const helpCode = await main(['node', 'undohaven', 'help'])
    assert.equal(helpCode, 0)
    const help = logs.join('\n')
    assert.match(help, /plugins update/)
    assert.match(help, /plugins restore --pre-update/)
    assert.match(help, /guard plugins update/)
    assert.match(help, /guard plugins restore/)
    assert.match(help, /dshmarket/)
    const commands = [
      ['plugins', 'update', SIDEBAR],
      ['plugins', 'restore', '--pre-update'],
      ['guard', 'plugins', 'update', SIDEBAR],
      ['guard', 'plugins', 'restore'],
    ]
    for (const args of commands) {
      errors.length = 0
      const code = await main(['node', 'undohaven', ...args, '--dsh-home', fx.dsh, '--data-dir', fx.data, '--json'])
      assert.equal(code, 4, args.join(' '))
      const body = JSON.parse(errors.join('\n'))
      assert.equal(body.code, 'pro_required')
    }
  } finally {
    console.log = log
    console.error = error
    await rm(fx.root, { recursive: true, force: true })
  }
})
