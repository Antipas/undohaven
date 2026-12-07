import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { runCli } from '../../../test/harness.js'
import {
  assessWorkingDirectory,
  createSnapshot,
  establishKeys,
  inspectZstd,
  listSnapshots,
  parseRemapSpec,
  pathsEquivalent,
  planPathRemap,
  projectKey,
  remapPath,
  restoreSnapshot,
  worktreeLayout,
} from '../src/index.js'
import { isZstd } from '../src/session.js'

const PASS = 'correct horse battery'

function hostOk(artifact) {
  if (!artifact?.header || artifact.header.type !== 'session' || artifact.header.version !== 4) {
    throw new Error('host refused session header')
  }
  if (typeof artifact.header.cwd !== 'string' || artifact.header.cwd.includes('\n')) {
    throw new Error('host refused cwd')
  }
  return artifact
}

function header(id, cwd, extra = {}) {
  return {
    type: 'session',
    version: 4,
    id,
    createdAt: 1,
    cwd,
    isSeeded: false,
    delegationDepth: 0,
    ...extra,
  }
}

function zstdLog(head, events) {
  const first = zstdCompressSync(Buffer.from(`${JSON.stringify(head)}\n`))
  const rest = zstdCompressSync(Buffer.from(`${events.map((event) => JSON.stringify(event)).join('\n')}\n`))
  return Buffer.concat([first, rest])
}

function plainLog(head, events) {
  return Buffer.from(`${[JSON.stringify(head), ...events.map((event) => JSON.stringify(event))].join('\n')}\n`)
}

function tailOf(buf) {
  if (isZstd(buf)) {
    const info = inspectZstd(buf)
    return Buffer.from(buf.subarray(info.frames[0].end))
  }
  const nl = buf.indexOf(0x0a)
  return Buffer.from(buf.subarray(nl + 1))
}

function firstHeader(buf) {
  if (isZstd(buf)) {
    const info = inspectZstd(buf)
    const plain = Buffer.from(zstdDecompressSync(buf.subarray(info.frames[0].start, info.frames[0].end)))
    assert.equal(plain.indexOf(0x0a), plain.length - 1)
    return JSON.parse(plain.subarray(0, plain.length - 1).toString('utf8'))
  }
  const nl = buf.indexOf(0x0a)
  return JSON.parse(buf.subarray(0, nl).toString('utf8'))
}

async function layout() {
  const root = await mkdtemp(join(tmpdir(), 'uh-remap-'))
  const dsh = join(root, 'dsh')
  const agents = join(root, 'agents')
  const data = join(root, 'data')
  await mkdir(join(dsh, 'storages'), { recursive: true })
  await mkdir(agents, { recursive: true })
  const keys = await establishKeys(data, PASS)
  return { root, dsh, agents, data, keys }
}

async function putSession(dsh, id, cwd, events, { zstd = true, extra = {} } = {}) {
  const key = projectKey(cwd)
  const dir = join(dsh, 'sessions', key, id)
  await mkdir(dir, { recursive: true })
  const head = header(id, cwd, extra)
  const body = zstd ? zstdLog(head, events) : plainLog(head, events)
  const file = join(dir, zstd ? 'session.v4.jsonl.zstd' : 'session.v4.jsonl')
  await writeFile(file, body)
  return { file, body, key, head }
}

async function restore(ctx, extra = {}) {
  const snap = await createSnapshot({
    dataDir: ctx.data,
    dshHome: ctx.dsh,
    agentsHome: ctx.agents,
    dek: ctx.keys.dek,
    kind: 'manual',
  })
  return restoreSnapshot({
    dataDir: ctx.data,
    dshHome: ctx.dsh,
    agentsHome: ctx.agents,
    id: snap.id,
    dek: ctx.keys.dek,
    skipLockCheck: true,
    skipSafety: true,
    tier: 'pro',
    confirmRemap: true,
    officialRestore: hostOk,
    ...extra,
  })
}

test('projectKey matches the host rules for separators, drives, and case-equivalent paths', () => {
  assert.equal(projectKey('/Users/alice/src/app'), '--Users-alice-src-app--')
  assert.equal(projectKey('\\Users\\alice\\src\\app'), projectKey('/Users/alice/src/app'))
  assert.equal(projectKey('C:\\Users\\alice\\src\\app'), '--C-Users-alice-src-app--')
  assert.equal(projectKey('C:/Users/alice/src/app'), '--C-Users-alice-src-app--')
  assert.equal(pathsEquivalent('C:\\Users\\Alice\\App', 'c:/users/alice/app'), true)
  assert.equal(pathsEquivalent('/Users/Alice/App', '/users/alice/app'), true)
  assert.equal(pathsEquivalent('/tmp/Foo', '/tmp/foo', { platform: 'linux' }), false)
  assert.equal(pathsEquivalent('/tmp/Foo', '/tmp/foo', { platform: 'darwin' }), true)
  assert.equal(pathsEquivalent('/Users/alice/app', '/Users/alice/app-wt'), false)
  const layoutWt = worktreeLayout('/Users/alice/app/.worktrees/feature')
  assert.equal(layoutWt.repo, '/Users/alice/app')
  assert.equal(layoutWt.root, '/Users/alice/app/.worktrees/feature')
  assert.equal(
    remapPath('/Users/alice/app/.worktrees/feature', [{ from: '/Users/alice/app', to: '/Users/bob/app' }]),
    '/Users/alice/app/.worktrees/feature',
  )
  assert.equal(
    remapPath('/Users/alice/app/.worktrees/feature', [{ from: '/Users/alice', to: '/Users/bob' }]),
    '/Users/bob/app/.worktrees/feature',
  )
  assert.equal(
    remapPath('/Users/alice/app-wt', [{ from: '/Users/alice/app', to: '/Users/bob/app' }]),
    '/Users/alice/app-wt',
  )
  assert.equal(
    remapPath('/Users/alice/src/app', [{ from: '/Users/alice', to: 'C:\\Users\\bob' }]),
    'C:\\Users\\bob\\src\\app',
  )
  assert.equal(
    remapPath('C:\\Users\\alice\\src\\app', [{ from: 'C:\\Users\\alice', to: '/Users/bob' }]),
    '/Users/bob/src/app',
  )
  assert.throws(() => parseRemapSpec('relative=nope'), /absolute/)
})

test('a missing header cwd is WORKING_DIRECTORY_UNAVAILABLE until the header points at a real directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'uh-cwd-'))
  const original = join(root, 'proj')
  await mkdir(original)
  const current = join(root, 'moved-away')
  const absent = join(root, 'also-gone')
  const dead = await assessWorkingDirectory({ current, original: absent })
  assert.equal(dead.ok, false)
  assert.equal(dead.code, 'WORKING_DIRECTORY_UNAVAILABLE')
  assert.match(dead.message, /working-directory: directory does not exist:/)
  assert.match(dead.message, /also-gone/)
  assert.match(dead.message, /moved-away/)
  const recovered = await assessWorkingDirectory({ current, original })
  assert.equal(recovered.ok, true)
  assert.equal(recovered.recovered, true)
  assert.equal(recovered.cwd, original)
  const kept = await assessWorkingDirectory({ current: original, original: absent })
  assert.equal(kept.ok, true)
  assert.equal(kept.recovered, false)
  assert.equal(kept.cwd, original)
  await rm(root, { recursive: true, force: true })
})

test('restore is a no-op when the stored path already matches this machine', async () => {
  const ctx = await layout()
  const dir = join(ctx.root, 'Project')
  await mkdir(dir)
  const events = [{ type: 'workspace-root/change', cwd: dir, marker: 'KEEP' }]
  const stored = await putSession(ctx.dsh, 'sess-same', join(ctx.root, 'project'), events)
  await writeFile(join(ctx.dsh, 'storages', 'workspace.json'), JSON.stringify({
    tables: { workspaces: { ws: { path: join(ctx.root, 'project'), sessionIds: ['sess-same'], title: 'Same' } } },
  }))
  const slashHeader = dir.split('/').join('\\')
  await putSession(ctx.dsh, 'sess-slash', slashHeader, [{ type: 'user/message', marker: 'SLASH' }], { zstd: false })
  const before = await readFile(stored.file)
  const result = await restore(ctx, {
    platform: 'darwin',
    remap: [{ from: ctx.root, to: join(ctx.root, 'elsewhere') }],
  })
  assert.equal(result.remap.status, 'unchanged')
  assert.deepEqual(await readFile(stored.file), before)
  const rows = await listSnapshots({ dataDir: ctx.data, dek: ctx.keys.dek })
  assert.equal(rows.filter((row) => row.kind === 'pre-remap').length, 0)
  const workspace = JSON.parse(await readFile(join(ctx.dsh, 'storages', 'workspace.json'), 'utf8'))
  assert.equal(workspace.tables.workspaces.ws.path, join(ctx.root, 'project'))
  await rm(ctx.root, { recursive: true, force: true })
})

test('same-OS restore with a different home rewrites only the first frame', async () => {
  const ctx = await layout()
  const oldHome = '/home/undohaven-alice-f726'
  const oldCwd = `${oldHome}/src/app`
  const newHome = join(ctx.root, 'bob')
  const newCwd = `${newHome}/src/app`
  await mkdir(newCwd, { recursive: true })
  const marker = 'EVENT_MARKER_DO_NOT_TOUCH'
  const events = [
    { type: 'workspace-root/change', cwd: `${oldCwd}/wt`, marker },
    { type: 'user/message', text: marker.repeat(80) },
  ]
  const mainLog = await putSession(ctx.dsh, 'sess-main', oldCwd, events)
  const fork = await putSession(ctx.dsh, 'sess-fork', oldCwd, [{ type: 'session/end-seed', inherited: true, marker }], {
    zstd: false,
    extra: { isSeeded: true },
  })
  await writeFile(join(ctx.dsh, 'storages', 'workspace.json'), JSON.stringify({
    tables: {
      workspaces: {
        ws: { path: oldCwd, sessionIds: ['sess-main', 'sess-fork'], title: 'App' },
      },
    },
  }))
  const result = await restore(ctx, { remap: [{ from: oldHome, to: newHome }] })
  assert.equal(result.remap.status, 'remapped')
  assert.equal(result.remap.rolledBack, false)
  assert.equal(result.remap.files.length, 2)
  const moved = await readFile(join(ctx.dsh, 'sessions', projectKey(newCwd), 'sess-main', 'session.v4.jsonl.zstd'))
  assert.equal(firstHeader(moved).cwd, newCwd)
  assert.equal(firstHeader(moved).id, 'sess-main')
  assert.deepEqual(tailOf(moved), tailOf(mainLog.body))
  assert.equal(await readFile(mainLog.file).then(() => true, () => false), false)
  const forkBytes = await readFile(join(ctx.dsh, 'sessions', projectKey(newCwd), 'sess-fork', 'session.v4.jsonl'))
  const forkHeader = firstHeader(forkBytes)
  assert.equal(forkHeader.cwd, newCwd)
  assert.equal(forkHeader.isSeeded, true)
  assert.deepEqual(tailOf(forkBytes), tailOf(fork.body))
  const workspace = JSON.parse(await readFile(join(ctx.dsh, 'storages', 'workspace.json'), 'utf8'))
  assert.equal(workspace.tables.workspaces.ws.path, newCwd)
  assert.deepEqual(workspace.tables.workspaces.ws.sessionIds, ['sess-main', 'sess-fork'])
  assert.equal(workspace.tables.workspaces.ws.title, 'App')
  await rm(ctx.root, { recursive: true, force: true })
})

test('Mac to Windows rewrites the header with backslashes and a new project key', async () => {
  const ctx = await layout()
  const oldCwd = '/Users/undohaven-alice-f726/src/app'
  const events = [{ type: 'workspace-root/change', cwd: '/Users/undohaven-alice-f726/src/app-wt', marker: 'MAC' }]
  const stored = await putSession(ctx.dsh, 'sess-mac', oldCwd, events)
  await writeFile(join(ctx.dsh, 'storages', 'workspace.json'), JSON.stringify({
    tables: { workspaces: { ws: { path: oldCwd, sessionIds: ['sess-mac'] } } },
  }))
  const result = await restore(ctx, {
    remap: [{ from: '/Users/undohaven-alice-f726', to: 'C:\\Users\\undohaven-bob-f726' }],
  })
  assert.equal(result.remap.status, 'remapped')
  assert.equal(result.remap.files[0].destinationMissing, true)
  const next = 'C:\\Users\\undohaven-bob-f726\\src\\app'
  const file = join(ctx.dsh, 'sessions', '--C-Users-undohaven-bob-f726-src-app--', 'sess-mac', 'session.v4.jsonl.zstd')
  const buf = await readFile(file)
  assert.equal(firstHeader(buf).cwd, next)
  assert.deepEqual(tailOf(buf), tailOf(stored.body))
  assert.equal(JSON.parse(await readFile(join(ctx.dsh, 'storages', 'workspace.json'), 'utf8')).tables.workspaces.ws.path, next)
  await rm(ctx.root, { recursive: true, force: true })
})

test('Windows to Mac rewrites the header with forward slashes', async () => {
  const ctx = await layout()
  const oldCwd = 'C:\\Users\\undohaven-alice-f726\\src\\app'
  const newHome = join(ctx.root, 'mac')
  const newCwd = `${newHome}/src/app`
  await mkdir(newCwd, { recursive: true })
  const events = [{ type: 'workspace-root/change', cwd: 'C:\\Users\\undohaven-alice-f726\\src\\app-wt', marker: 'WIN' }]
  const stored = await putSession(ctx.dsh, 'sess-win', oldCwd, events, { zstd: false })
  await writeFile(join(ctx.dsh, 'storages', 'workspace.json'), JSON.stringify({
    tables: { workspaces: { ws: { path: oldCwd, sessionIds: ['sess-win'] } } },
  }))
  const result = await restore(ctx, {
    remap: [{ from: 'C:\\Users\\undohaven-alice-f726', to: newHome }],
  })
  assert.equal(result.remap.status, 'remapped')
  assert.equal(result.remap.files[0].destinationMissing, false)
  const buf = await readFile(join(ctx.dsh, 'sessions', projectKey(newCwd), 'sess-win', 'session.v4.jsonl'))
  assert.equal(firstHeader(buf).cwd, newCwd)
  assert.deepEqual(tailOf(buf), tailOf(stored.body))
  assert.equal(JSON.parse(await readFile(join(ctx.dsh, 'storages', 'workspace.json'), 'utf8')).tables.workspaces.ws.path, newCwd)
  await rm(ctx.root, { recursive: true, force: true })
})

test('a repository mapping does not swallow a worktree, and an existing linked worktree stays', async () => {
  const ctx = await layout()
  const alice = join(ctx.root, 'alice')
  const main = join(alice, 'app')
  const wt = join(main, '.worktrees', 'feature')
  const sibling = join(alice, 'app-wt')
  const bobApp = join(ctx.root, 'bob', 'app')
  await mkdir(sibling, { recursive: true })
  await writeFile(join(sibling, '.git'), 'gitdir: /tmp/main.git/worktrees/app-wt\n')
  await mkdir(bobApp, { recursive: true })
  const mainEvents = [{ type: 'workspace-root/change', cwd: wt, marker: 'WT_EVENT' }]
  const mainLog = await putSession(ctx.dsh, 'sess-main', main, mainEvents)
  const wtLog = await putSession(ctx.dsh, 'sess-wt', wt, [{ type: 'user/message', marker: 'IN_WORKTREE' }])
  const sideLog = await putSession(ctx.dsh, 'sess-side', sibling, [{ type: 'user/message', marker: 'SIDE' }], { zstd: false })
  await writeFile(join(ctx.dsh, 'storages', 'workspace.json'), JSON.stringify({
    tables: {
      workspaces: {
        main: { path: main, sessionIds: ['sess-main'], title: 'Main' },
        wt: { path: wt, sessionIds: ['sess-wt'], title: 'Feature' },
        side: { path: sibling, sessionIds: ['sess-side'], title: 'Side' },
      },
    },
  }))
  const result = await restore(ctx, { remap: [{ from: main, to: bobApp }] })
  assert.equal(result.remap.status, 'remapped')
  const moved = await readFile(join(ctx.dsh, 'sessions', projectKey(bobApp), 'sess-main', 'session.v4.jsonl.zstd'))
  assert.equal(firstHeader(moved).cwd, bobApp)
  assert.deepEqual(tailOf(moved), tailOf(mainLog.body))
  const wtBytes = await readFile(wtLog.file)
  assert.equal(firstHeader(wtBytes).cwd, wt)
  assert.deepEqual(tailOf(wtBytes), tailOf(wtLog.body))
  const sideBytes = await readFile(sideLog.file)
  assert.equal(firstHeader(sideBytes).cwd, sibling)
  const workspace = JSON.parse(await readFile(join(ctx.dsh, 'storages', 'workspace.json'), 'utf8'))
  assert.equal(workspace.tables.workspaces.main.path, bobApp)
  assert.equal(workspace.tables.workspaces.wt.path, wt)
  assert.equal(workspace.tables.workspaces.side.path, sibling)
  assert.deepEqual(workspace.tables.workspaces.wt.sessionIds, ['sess-wt'])
  await rm(ctx.root, { recursive: true, force: true })
})

test('a home mapping moves a worktree checkout separately from the main project key', async () => {
  const ctx = await layout()
  const alice = join(ctx.root, 'alice')
  const bob = join(ctx.root, 'bob')
  const main = join(alice, 'app')
  const wt = join(main, '.worktrees', 'feature')
  const sibling = join(alice, 'app-wt')
  await mkdir(join(bob, 'app'), { recursive: true })
  await putSession(ctx.dsh, 'sess-main', main, [{ type: 'user/message', marker: 'M' }])
  await putSession(ctx.dsh, 'sess-wt', wt, [{ type: 'user/message', marker: 'W' }])
  await mkdir(sibling, { recursive: true })
  await writeFile(join(sibling, '.git'), 'gitdir: /tmp/repo.git/worktrees/app-wt\n')
  const side = await putSession(ctx.dsh, 'sess-side', sibling, [{ type: 'user/message', marker: 'S' }])
  const before = await readFile(side.file)
  const result = await restore(ctx, { remap: [{ from: alice, to: bob }] })
  assert.equal(result.remap.status, 'remapped')
  const mainCwd = join(bob, 'app')
  const wtCwd = join(bob, 'app', '.worktrees', 'feature')
  assert.notEqual(projectKey(mainCwd), projectKey(wtCwd))
  assert.equal(firstHeader(await readFile(join(ctx.dsh, 'sessions', projectKey(mainCwd), 'sess-main', 'session.v4.jsonl.zstd'))).cwd, mainCwd)
  assert.equal(firstHeader(await readFile(join(ctx.dsh, 'sessions', projectKey(wtCwd), 'sess-wt', 'session.v4.jsonl.zstd'))).cwd, wtCwd)
  assert.deepEqual(await readFile(side.file), before)
  await rm(ctx.root, { recursive: true, force: true })
})

test('a host load failure rolls the remapped sessions back to the snapshot', async () => {
  const ctx = await layout()
  const oldCwd = '/home/undohaven-alice-f726/src/app'
  const stored = await putSession(ctx.dsh, 'sess-back', oldCwd, [{ type: 'user/message', marker: 'BACK' }])
  await writeFile(join(ctx.dsh, 'storages', 'workspace.json'), JSON.stringify({
    tables: { workspaces: { ws: { path: oldCwd, sessionIds: ['sess-back'] } } },
  }))
  const original = await readFile(stored.file)
  const result = await restore(ctx, {
    remap: [{ from: '/home/undohaven-alice-f726', to: join(ctx.root, 'bob') }],
    officialRestore: () => {
      throw new Error('host refused the rewritten session')
    },
  })
  assert.equal(result.remap.status, 'rolled_back')
  assert.equal(result.remap.rolledBack, true)
  assert.match(result.remap.verifyError, /host refused/)
  assert.deepEqual(await readFile(stored.file), original)
  assert.equal(firstHeader(await readFile(stored.file)).cwd, oldCwd)
  const moved = join(ctx.dsh, 'sessions', projectKey(join(ctx.root, 'bob', 'src', 'app')))
  assert.equal(await readFile(join(moved, 'sess-back', 'session.v4.jsonl.zstd')).then(() => true, () => false), false)
  assert.equal(JSON.parse(await readFile(join(ctx.dsh, 'storages', 'workspace.json'), 'utf8')).tables.workspaces.ws.path, oldCwd)
  await rm(ctx.root, { recursive: true, force: true })
})

test('a first frame that is not one header line is not published', async () => {
  const ctx = await layout()
  const oldCwd = '/home/undohaven-alice-f726/src/bad'
  const key = projectKey(oldCwd)
  const dir = join(ctx.dsh, 'sessions', key, 'sess-bad')
  await mkdir(dir, { recursive: true })
  const smashed = zstdCompressSync(Buffer.from(`${JSON.stringify(header('sess-bad', oldCwd))}\n${JSON.stringify({ type: 'user/message' })}\n`))
  const file = join(dir, 'session.v4.jsonl.zstd')
  await writeFile(file, smashed)
  const result = await restore(ctx, {
    remap: [{ from: '/home/undohaven-alice-f726', to: join(ctx.root, 'bob') }],
  })
  assert.equal(result.remap.rolledBack, true)
  assert.match(result.remap.verifyError, /exactly one header line/)
  assert.deepEqual(await readFile(file), smashed)
  await rm(ctx.root, { recursive: true, force: true })
})

test('free restore and an unconfirmed Pro restore leave the header cwd untouched', async () => {
  const ctx = await layout()
  const oldCwd = '/home/undohaven-alice-f726/src/app'
  const stored = await putSession(ctx.dsh, 'sess-free', oldCwd, [{ type: 'user/message', marker: 'FREE' }])
  const original = await readFile(stored.file)
  const denied = await restore(ctx, {
    tier: 'free',
    remap: [{ from: '/home/undohaven-alice-f726', to: join(ctx.root, 'bob') }],
  })
  assert.equal(denied.remap.status, 'pro_required')
  assert.deepEqual(await readFile(stored.file), original)
  const pending = await restore(ctx, { tier: 'pro', confirmRemap: false, remap: [] })
  assert.equal(pending.remap.status, 'needs_confirmation')
  assert.ok(pending.remap.proposals.length > 0)
  assert.deepEqual(await readFile(stored.file), original)
  const planned = await planPathRemap({ dshHome: ctx.dsh, home: join(ctx.root, 'suggested') })
  assert.equal(planned.suggestions[0].from, '/home/undohaven-alice-f726')
  assert.equal(planned.suggestions[0].to, join(ctx.root, 'suggested'))
  await rm(ctx.root, { recursive: true, force: true })
})

test('an official relocate hook is used instead of rewriting the header', async () => {
  const ctx = await layout()
  const oldCwd = '/home/undohaven-alice-f726/src/app'
  const stored = await putSession(ctx.dsh, 'sess-off', oldCwd, [{ type: 'user/message', marker: 'OFF' }])
  const original = await readFile(stored.file)
  let seen = null
  const result = await restore(ctx, {
    remap: [{ from: '/home/undohaven-alice-f726', to: join(ctx.root, 'bob') }],
    officialRelocate: async (request) => {
      seen = request
      return { ok: true }
    },
  })
  assert.equal(result.remap.status, 'official')
  assert.equal(seen.sessions[0].from, oldCwd)
  assert.deepEqual(await readFile(stored.file), original)
  await rm(ctx.root, { recursive: true, force: true })
})

test('the command help names path remap, and a free --remap restore keeps the original cwd', async () => {
  const helped = await runCli(['help'], process.env).exited
  assert.equal(helped.code, 0, helped.err)
  assert.match(helped.out, /--remap/)
  const ctx = await layout()
  const oldCwd = '/home/undohaven-alice-f726/src/app'
  const stored = await putSession(ctx.dsh, 'sess-cli', oldCwd, [{ type: 'user/message', marker: 'CLI' }])
  const env = {
    ...process.env,
    DSH_HOME: ctx.dsh,
    DSH_AGENTS_HOME: ctx.agents,
    UNDOHAVEN_HOME: ctx.data,
    UNDOHAVEN_PASSPHRASE: PASS,
  }
  delete env.UNDOHAVEN_API
  const snap = await runCli(['snapshot', '--json'], env).exited
  assert.equal(snap.code, 0, snap.err + snap.out)
  const id = snap.out.split('\n').map((line) => line.trim()).filter((line) => line.startsWith('{')).map((line) => JSON.parse(line)).find((row) => row.id)?.id
  await writeFile(stored.file, Buffer.from('mutated\n'))
  const restored = await runCli(['restore', '--to', id, '--json', '--remap', `${'/home/undohaven-alice-f726'}=${join(ctx.root, 'bob')}`], env).exited
  assert.equal(restored.code, 4, restored.err + restored.out)
  assert.match(restored.out, /pro_required|专业版|Pro/)
  assert.equal(firstHeader(await readFile(stored.file)).cwd, oldCwd)
  await rm(ctx.root, { recursive: true, force: true })
})
