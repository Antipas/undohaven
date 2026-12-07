import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { establishKeys } from '../src/index.js'
import { preflightPlugin } from '../src/guard.js'
import { doctor } from '../src/doctor.js'
import { repairStartup, startupCheckup, undoStartupRepair } from '../src/startup-doctor.js'
import { inspectZstd } from '../src/session.js'
import { repairBrokenSessions, undoBrokenSessionRepair, inspectSessionHome } from '../src/session-repair.js'

const PASS = 'correct horse battery'
const HOST = '0.2.2-rc.5'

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

function line(value) {
  return JSON.stringify(value)
}

test('preflight blocks an official plugin for the wrong platform and only warns on a third-party one', async () => {
  const root = await mkdtemp(join(tmpdir(), 'uh-pre-plat-'))
  const official = join(root, 'official')
  const third = join(root, 'third')
  const match = join(root, 'match')
  const skew = join(root, 'skew')
  await mkdir(official, { recursive: true })
  await mkdir(third, { recursive: true })
  await mkdir(match, { recursive: true })
  await mkdir(skew, { recursive: true })
  await writeJson(join(official, 'package.json'), {
    name: '@deepseek-ai/dsh-cua-bundle',
    version: '0.2.2-alpha.2',
    dsh: { bundle: { platforms: ['darwin'] } },
  })
  await writeJson(join(third, 'package.json'), {
    name: 'dsh-local-tool',
    version: '1.0.0',
    os: ['darwin'],
  })
  await writeJson(join(match, 'package.json'), {
    name: '@deepseek-ai/dsh-cua-bundle',
    version: HOST,
    dsh: { bundle: { platforms: ['win32', 'darwin'] } },
  })
  await writeJson(join(skew, 'package.json'), {
    name: 'dsh-local-tool',
    version: '1.0.0',
    dependencies: { '@deepseek-ai/dsh-storage-domain': '0.2.2-alpha.2' },
  })
  const blocked = await preflightPlugin(official, { platform: 'win32', hostVersion: HOST })
  assert.equal(blocked.block, true)
  assert.equal(blocked.pattern, 'unsupported-official-platform')
  assert.equal(blocked.platform.official, true)
  assert.match(blocked.en, /blocked before install/)
  assert.match(blocked.en, /darwin/)
  const warned = await preflightPlugin(third, { platform: 'win32' })
  assert.equal(warned.block, false)
  assert.equal(warned.warn, true)
  assert.match(warned.en, /not blocked/)
  const allowed = await preflightPlugin(match, { platform: 'win32', hostVersion: HOST })
  assert.equal(allowed.block, false)
  assert.equal(allowed.warn, false)
  const pinned = await preflightPlugin(skew, { platform: 'win32', hostVersion: HOST })
  assert.equal(pinned.block, false)
  assert.equal(pinned.warn, true)
  assert.deepEqual(pinned.skew, ['@deepseek-ai/dsh-storage-domain@0.2.2-alpha.2'])
  await rm(root, { recursive: true, force: true })
})

test('a not-removable official remove still moves the replaced packages aside', async () => {
  const root = await mkdtemp(join(tmpdir(), 'uh-force-'))
  const dsh = join(root, 'dsh')
  const data = join(root, 'data')
  const profile = join(dsh, 'profiles', 'desktop')
  const nm = join(profile, 'node_modules')
  await writeJson(join(profile, 'package.json'), {
    private: true,
    dependencies: {
      '@deepseek-ai/dsh-cua-bundle': '0.2.2-alpha.2',
      'dsh-pet': '1.0.0',
    },
  })
  await writeJson(join(nm, '@deepseek-ai', 'dsh-cua-bundle', 'package.json'), {
    name: '@deepseek-ai/dsh-cua-bundle',
    version: '0.2.2-alpha.2',
    dsh: { bundle: { platforms: ['darwin'] } },
    dependencies: { '@deepseek-ai/dsh-storage-domain': '0.2.2-alpha.2' },
  })
  await writeJson(join(nm, '@deepseek-ai', 'dsh-storage-domain', 'package.json'), {
    name: '@deepseek-ai/dsh-storage-domain',
    version: '0.2.2-alpha.2',
  })
  await writeJson(join(nm, '@deepseek-ai', 'dsh-kept', 'package.json'), {
    name: '@deepseek-ai/dsh-kept',
    version: HOST,
  })
  await writeJson(join(nm, 'dsh-pet', 'package.json'), { name: 'dsh-pet', version: '1.0.0' })
  const session = join(dsh, 'sessions', 'ws', 'sess-keep', 'session.v4.jsonl.zstd')
  await mkdir(join(session, '..'), { recursive: true })
  await writeFile(session, Buffer.from('still-here'))
  const runtime = join(root, 'desktop-runtime.json')
  await writeJson(runtime, { release: { version: HOST } })
  const { dek } = await establishKeys(data, PASS)
  const result = await repairStartup({
    tier: 'pro',
    dek,
    dshHome: dsh,
    dataDir: data,
    env: env(),
    runtimeFile: runtime,
    platform: 'win32',
    install: false,
    restoreConfig: false,
    removeBundle: async () => ({ removed: false, reason: 'not-removable' }),
  })
  assert.equal(result.repaired, true)
  const forced = result.actions.find((item) => item.action === 'force_remove_bundle')
  assert.equal(forced.reason, 'not-removable')
  assert.equal(forced.removed, true)
  assert.ok(forced.moved.includes('@deepseek-ai/dsh-storage-domain'))
  assert.equal(forced.moved.includes('@deepseek-ai/dsh-kept'), false)
  const pkg = JSON.parse(await readFile(join(profile, 'package.json'), 'utf8'))
  assert.equal(pkg.dependencies['@deepseek-ai/dsh-cua-bundle'], undefined)
  assert.equal(pkg.dependencies['dsh-pet'], '1.0.0')
  assert.equal(await readFile(join(nm, 'dsh-pet', 'package.json'), 'utf8').then((text) => JSON.parse(text).name), 'dsh-pet')
  assert.equal(JSON.parse(await readFile(join(nm, '@deepseek-ai', 'dsh-kept', 'package.json'), 'utf8')).version, HOST)
  assert.equal(await readFile(session, 'utf8'), 'still-here')
  const after = await startupCheckup(dsh, { env: env(), runtimeFile: runtime, platform: 'win32', install: false })
  assert.equal(after.findings.some((item) => item.code === 'shadowed_official'), false)
  await rm(root, { recursive: true, force: true })
})

test('a UTF-8 BOM on the profile package.json is stripped and the rest of the file stays', async () => {
  const root = await mkdtemp(join(tmpdir(), 'uh-bom-'))
  const dsh = join(root, 'dsh')
  const data = join(root, 'data')
  const profile = join(dsh, 'profiles', 'desktop')
  const body = `{${'\r\n'}  "private": true${'\r\n'}}`
  const original = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body)])
  await mkdir(profile, { recursive: true })
  await writeFile(join(profile, 'package.json'), original)
  const report = await startupCheckup(dsh, { env: env() })
  const bom = report.findings.find((item) => item.code === 'utf8_bom' && item.detail.file === 'package.json')
  assert.ok(bom)
  assert.match(bom.en, /\\uFEFF|Unexpected token/)
  assert.match(bom.en, /14851/)
  assert.equal(bom.detail.also, 'https://github.com/deepseek-ai/deepseek-harness/discussions/14851')
  const { dek } = await establishKeys(data, PASS)
  const result = await repairStartup({
    tier: 'pro',
    dek,
    dshHome: dsh,
    dataDir: data,
    env: env(),
    install: false,
    restoreConfig: false,
  })
  assert.equal(result.actions.some((item) => item.action === 'strip_bom'), true)
  const next = await readFile(join(profile, 'package.json'))
  assert.equal(next[0], 0x7b)
  assert.deepEqual(next, Buffer.from(body))
  assert.equal(JSON.parse(next.toString('utf8')).private, true)
  const undone = await undoStartupRepair({ tier: 'pro', dek, dshHome: dsh, dataDir: data, env: env() })
  assert.equal(undone.snapshotId, result.snapshotId)
  assert.deepEqual(await readFile(join(profile, 'package.json')), original)
  await rm(root, { recursive: true, force: true })
})

test('one stale workspace id is removed and the other workspaces stay listed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'uh-ws-'))
  const dsh = join(root, 'dsh')
  const data = join(root, 'data')
  await mkdir(join(dsh, 'profiles', 'desktop'), { recursive: true })
  await writeJson(join(dsh, 'profiles', 'desktop', 'package.json'), { private: true })
  const original = {
    global: { workspaceIds: ['ws-keep', 'ws-gone', 'ws-other'] },
    tables: {
      workspaces: {
        'ws-keep': { path: '/work/keep', title: 'Keep', sessionIds: ['sess-a', 'sess-unreadable'] },
        'ws-other': { path: '/work/other', title: 'Other', sessionIds: ['sess-c'] },
      },
    },
  }
  const workspacePath = join(dsh, 'storages', 'workspace.json')
  await writeJson(workspacePath, original)
  const home = await doctor(dsh, env())
  const found = home.findings.find((item) => item.code === 'workspace_order_missing')
  assert.deepEqual(found.detail.missing, ['ws-gone'])
  assert.match(found.quote, /registry order references missing workspace 'ws-gone'/)
  assert.equal(found.url, 'https://github.com/deepseek-ai/deepseek-harness/discussions/14873')
  const { dek } = await establishKeys(data, PASS)
  const result = await repairStartup({
    tier: 'pro',
    dek,
    dshHome: dsh,
    dataDir: data,
    env: env(),
    install: false,
    restoreConfig: false,
  })
  assert.equal(result.actions.some((item) => item.action === 'isolate_workspace'), true)
  const repaired = JSON.parse(await readFile(workspacePath, 'utf8'))
  assert.deepEqual(repaired.global.workspaceIds, ['ws-keep', 'ws-other'])
  assert.deepEqual(repaired.tables.workspaces['ws-keep'].sessionIds, ['sess-a', 'sess-unreadable'])
  assert.deepEqual(repaired.tables.workspaces['ws-other'].sessionIds, ['sess-c'])
  assert.equal(repaired.tables.workspaces['ws-keep'].title, 'Keep')
  const again = await doctor(dsh, env())
  assert.equal(again.findings.some((item) => item.code === 'workspace_order_missing'), false)
  const undone = await undoStartupRepair({ tier: 'pro', dek, dshHome: dsh, dataDir: data, env: env() })
  assert.equal(undone.snapshotId, result.snapshotId)
  assert.deepEqual(JSON.parse(await readFile(workspacePath, 'utf8')).global.workspaceIds, ['ws-keep', 'ws-gone', 'ws-other'])
  await rm(root, { recursive: true, force: true })
})

test('a single-frame v4 log is re-framed and a failed session id stays in the workspace list', async () => {
  const root = await mkdtemp(join(tmpdir(), 'uh-frame-'))
  const dsh = join(root, 'dsh')
  const data = join(root, 'data')
  const agents = join(root, 'agents')
  await mkdir(agents, { recursive: true })
  const badDir = join(dsh, 'sessions', 'ws', 'sess-bad')
  const deadDir = join(dsh, 'sessions', 'ws', 'sess-dead')
  await mkdir(badDir, { recursive: true })
  await mkdir(deadDir, { recursive: true })
  const header = { version: 4, id: 'sess-bad', createdAt: 1, isSeeded: false, delegationDepth: 0, cwd: '/work/keep' }
  const events = [
    line(header),
    line({ seq: 0, type: 'system/message', surfaceOp: 'append', data: { message: { text: 'kept' } } }),
    line({ seq: 1, type: 'user/message', surfaceOp: 'append', data: { message: { text: 'also' } } }),
  ].join('\n') + '\n'
  const original = zstdCompressSync(Buffer.from(events))
  assert.equal(inspectZstd(original).frames.length, 1)
  await writeFile(join(badDir, 'session.v4.jsonl.zstd'), original)
  await writeFile(join(badDir, 'session.v4.jsonl.zstd.bak-9'), Buffer.from('backup-bytes'))
  await writeFile(join(deadDir, 'session.v4.jsonl.zstd'), Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 1, 2, 3]))
  await writeFile(join(deadDir, 'session.v4.jsonl.zstd.bak-2'), Buffer.from('dead-backup'))
  const workspace = {
    global: { workspaceIds: ['ws-keep', 'ws-other'] },
    tables: {
      workspaces: {
        'ws-keep': { path: '/work/keep', title: 'Keep', sessionIds: ['sess-stay'] },
        'ws-other': { path: '/work/other', title: 'Other', sessionIds: ['sess-other', 'sess-dead'] },
      },
    },
  }
  const workspacePath = join(dsh, 'storages', 'workspace.json')
  await writeJson(workspacePath, workspace)
  const exam = await inspectSessionHome(dsh)
  const framed = exam.findings.find((item) => item.code === 'zstd_single_frame' && item.sessionId === 'sess-bad')
  assert.equal(framed.repairable, true)
  assert.equal(framed.pending, true)
  assert.equal(framed.bak, 'session.v4.jsonl.zstd.bak-9')
  assert.match(framed.quote, /first frame is not exactly one header line/)
  const dead = exam.findings.find((item) => item.code === 'unreadable' && item.sessionId === 'sess-dead')
  assert.equal(dead.pending, true)
  assert.equal(dead.bak, 'session.v4.jsonl.zstd.bak-2')
  assert.match(dead.en, /does not remove it/)
  const { dek } = await establishKeys(data, PASS)
  const result = await repairBrokenSessions({
    tier: 'pro',
    dek,
    dshHome: dsh,
    agentsHome: agents,
    dataDir: data,
    skipLockCheck: true,
    officialRestore: async (artifact) => artifact,
  })
  assert.equal(result.repaired, true)
  assert.equal(result.workspace.changed, true)
  assert.deepEqual(result.workspace.added, [{ sessionId: 'sess-bad', workspaceId: 'ws-keep' }])
  const repaired = await readFile(join(badDir, 'session.v4.jsonl.zstd'))
  const frames = inspectZstd(repaired).frames
  assert.equal(frames.length, 2)
  const first = zstdDecompressSync(repaired.subarray(frames[0].start, frames[0].end)).toString('utf8')
  const second = zstdDecompressSync(repaired.subarray(frames[1].start, frames[1].end)).toString('utf8')
  assert.equal(first.indexOf('\n'), first.length - 1)
  assert.equal(JSON.parse(first.trim()).id, 'sess-bad')
  const body = second.trim().split('\n').map((item) => JSON.parse(item))
  assert.deepEqual(body.map((item) => item.type), ['system/message', 'user/message'])
  const listed = JSON.parse(await readFile(workspacePath, 'utf8'))
  assert.deepEqual(listed.tables.workspaces['ws-keep'].sessionIds, ['sess-stay', 'sess-bad'])
  assert.deepEqual(listed.tables.workspaces['ws-other'].sessionIds, ['sess-other', 'sess-dead'])
  assert.deepEqual(listed.global.workspaceIds, ['ws-keep', 'ws-other'])
  assert.deepEqual(await readFile(join(badDir, 'session.v4.jsonl.zstd.bak-9')), Buffer.from('backup-bytes'))
  const undone = await undoBrokenSessionRepair({
    tier: 'pro',
    dek,
    dshHome: dsh,
    agentsHome: agents,
    dataDir: data,
    skipLockCheck: true,
  })
  assert.equal(undone.snapshotId, result.snapshotId)
  assert.deepEqual(await readFile(join(badDir, 'session.v4.jsonl.zstd')), original)
  assert.deepEqual(JSON.parse(await readFile(workspacePath, 'utf8')).tables.workspaces['ws-keep'].sessionIds, ['sess-stay'])
  assert.ok(JSON.parse(await readFile(workspacePath, 'utf8')).tables.workspaces['ws-other'].sessionIds.includes('sess-dead'))
  await rm(root, { recursive: true, force: true })
})
