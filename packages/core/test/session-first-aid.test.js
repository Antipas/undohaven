import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { main } from '../../cli/src/main.js'
import { establishKeys } from '../src/index.js'
import { preflightPlugin, scanGuard, sessionBreakHits } from '../src/guard.js'
import { inspectZstd } from '../src/session.js'
import {
  inspectSessionHome,
  pluginCause,
  repairBrokenSessions,
  undoBrokenSessionRepair,
} from '../src/session-repair.js'

const PASS = 'correct horse battery'
const SECRET = 'SECRET_TOKEN_DO_NOT_PRINT'
const HOST_RESTORE = `
const SURFACE = new Set(['system/message', 'user/message', 'developer/message', 'assistant/message', 'tool/result'])
export function restoreReleasedV4Artifact(artifact) {
  const surface = []
  let head = false
  for (const [index, event] of artifact.events.entries()) {
    if (event.seq !== index) throw new Error('format v4 event is not dense')
    if (event.type === 'turn/end' && (event.data == null || event.data.reason == null || typeof event.data.reason.kind !== 'string')) {
      throw new Error("Cannot read properties of null (reading 'kind')")
    }
    if (!SURFACE.has(event.type) || event.surfaceOp !== 'append') continue
    if (event.type === 'system/message' && surface.length > 0 && !head) {
      throw new Error('system/message requires a protected first surface head')
    }
    if (event.type === 'system/message' && surface.length === 0) head = true
    surface.push(event.seq)
  }
  return artifact
}
`

function header(id) {
  return { version: 4, id, createdAt: 1, isSeeded: false, delegationDepth: 0, cwd: '/work' }
}

function line(value) {
  return JSON.stringify(value)
}

async function writeJson(file, value) {
  await mkdir(join(file, '..'), { recursive: true })
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`)
}

async function plantHost(dsh, source = HOST_RESTORE) {
  const dir = join(dsh, 'profiles', 'web', 'node_modules', '@deepseek-ai', 'dsh-session-format-v3-to-v4')
  await mkdir(join(dir, 'lib'), { recursive: true })
  await writeFile(join(dir, 'package.json'), `${JSON.stringify({ type: 'module', main: './lib/index.js' })}\n`)
  await writeFile(join(dir, 'lib', 'index.js'), source)
}

async function home() {
  const root = await mkdtemp(join(tmpdir(), 'uh-aid-'))
  const dsh = join(root, 'dsh')
  const data = join(root, 'data')
  await mkdir(join(dsh, 'profiles', 'web', 'node_modules', 'dsh-local-recall'), { recursive: true })
  await mkdir(join(root, 'agents'), { recursive: true })
  await writeJson(join(dsh, 'profiles', 'web', 'package.json'), {
    dependencies: { 'dsh-local-recall': '0.2.0' },
  })
  await writeJson(join(dsh, 'profiles', 'web', 'node_modules', 'dsh-local-recall', 'package.json'), {
    name: 'dsh-local-recall',
    version: '0.2.0',
  })
  return { root, dsh, data, agents: join(root, 'agents') }
}

function framesOf(buf) {
  const info = inspectZstd(buf)
  return info.frames.map((frame) => Buffer.from(buf.subarray(frame.start, frame.end)))
}

test('a plugin: source kind is the cause, including a matching installed package', () => {
  assert.equal(pluginCause('plugin', ['dsh-local-recall']), null)
  assert.equal(pluginCause('user', []), null)
  const named = pluginCause('plugin:local-recall-reminder', ['dsh-local-recall', 'dsh-other'])
  assert.equal(named.plugin, 'dsh-local-recall')
  assert.equal(named.sourceKind, 'plugin:local-recall-reminder')
  assert.equal(pluginCause('plugin:local-recall-reminder', []).plugin, 'local-recall-reminder')
})

test('preflight blocks a pre-step surface append and allows other plugins', async () => {
  const inline = [
    "ctx.on('agent/pre-step', () => {",
    "  session.append('user/message', {}, { surfaceOp: 'append' })",
    '})',
  ].join('\n')
  assert.equal(sessionBreakHits(inline).length, 1)
  assert.equal(sessionBreakHits("ctx.on('agent/pre-step', () => session.append('system/message', {}))").length, 0)
  const far = ['function later(session) {', "  session.append('user/message', {})", '}', ...Array(100).fill(''), "ctx.on('agent/pre-step', () => {})"].join('\n')
  assert.equal(sessionBreakHits(far).length, 0)
  const named = [
    'function injectReminder(session) {',
    "  session.append('user/message', {}, { surfaceOp: 'append' })",
    '}',
    ...Array(100).fill(''),
    "ctx.on('agent/pre-step', injectReminder)",
  ].join('\n')
  assert.equal(sessionBreakHits(named).length > 0, true)

  const root = await mkdtemp(join(tmpdir(), 'uh-pre-'))
  const bad = join(root, 'bad')
  const good = join(root, 'good')
  await mkdir(bad, { recursive: true })
  await mkdir(good, { recursive: true })
  await writeFile(join(bad, 'reminder.js'), inline)
  await writeFile(join(good, 'index.js'), "ctx.on('agent/pre-step', () => session.append('system/message', {}))\n")
  const blocked = await preflightPlugin(bad)
  assert.equal(blocked.block, true)
  assert.match(blocked.en, /first turn/)
  assert.equal((await preflightPlugin(good)).block, false)
  const scanned = await scanGuard({
    tier: 'free',
    dataDir: join(root, 'data'),
    dshHome: join(root, 'dsh'),
    plugins: [{ name: 'dsh-local-recall', version: '0.2.0', dir: bad, profile: 'web' }],
    blocklist: { entries: [] },
    audit: async () => ({ capabilities: [], destinations: [], buildScripts: [], redLines: [] }),
  })
  assert.equal(scanned.sessionRisk[0].pattern, 'pre-step-surface-append')
  assert.equal(scanned.blocked.length, 0)
  await rm(root, { recursive: true, force: true })
})

test('the exam attributes the broken record and does not print message text', async () => {
  const fx = await home()
  const recall = [
    line(header('sess-recall')),
    line({ seq: 0, type: 'turn/start', data: { turn: 1 } }),
    line({
      seq: 1,
      type: 'user/message',
      surfaceOp: 'append',
      source: { kind: 'plugin:local-recall-reminder' },
      data: { message: { content: SECRET } },
    }),
    line({ seq: 2, type: 'step/start', data: { turn: 1, step: 1 } }),
    line({ seq: 3, type: 'system/message', surfaceOp: 'append', data: { message: {} } }),
  ].join('\n')
  const dir = join(fx.dsh, 'sessions', 'ws', 'sess-recall')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(`${recall}\n`)))
  const report = await inspectSessionHome(fx.dsh)
  const hit = report.findings.find((item) => item.code === 'unprotected_head')
  assert.equal(hit.plugin, 'dsh-local-recall')
  assert.equal(hit.sourceKind, 'plugin:local-recall-reminder')
  assert.equal(hit.repairable, true)
  assert.equal(report.byPlugin[0].plugin, 'dsh-local-recall')
  assert.equal(JSON.stringify(report).includes(SECRET), false)
  await rm(fx.root, { recursive: true, force: true })
})

test('repair snapshots, keeps the original, verifies with the host restore, and undo puts it back', async () => {
  const fx = await home()
  await plantHost(fx.dsh)
  const recallEvents = [
    line(header('sess-recall')),
    line({ seq: 0, type: 'turn/start', data: { turn: 1 } }),
    line({
      seq: 1,
      type: 'user/message',
      surfaceOp: 'append',
      source: { kind: 'plugin:local-recall-reminder' },
      data: { message: { content: SECRET } },
    }),
    line({ seq: 2, type: 'step/start', data: { turn: 1, step: 1 } }),
    line({ seq: 3, type: 'system/message', surfaceOp: 'append', data: { message: {} } }),
    line({ seq: 4, type: 'session/title', data: { messageSeqs: [1, 3] }, sourceEventSeqs: [1] }),
    line({ seq: 5, type: 'session-log-deepseek/delivery-accepted', data: { throughSeq: 1, sessionId: 'sess-recall' } }),
    line({ seq: 6, type: 'user/message', surfaceOp: { startSeq: 3, endSeq: 3 }, sourceEventSeqs: [3], data: {} }),
  ]
  const recallPath = join(fx.dsh, 'sessions', 'ws', 'sess-recall', 'session.v4.jsonl.zstd')
  await mkdir(join(recallPath, '..'), { recursive: true })
  const recallBytes = zstdCompressSync(Buffer.from(`${recallEvents.join('\n')}\n`))
  await writeFile(recallPath, recallBytes)

  const endFrames = [
    zstdCompressSync(Buffer.from([
      line(header('sess-end')),
      line({ seq: 0, type: 'system/message', surfaceOp: 'append', data: { message: {} } }),
      line({ seq: 1, type: 'turn/start', data: { turn: 1 } }),
    ].join('\n') + '\n')),
    zstdCompressSync(Buffer.from(`${line({ seq: 2, type: 'turn/end', data: { turn: 1, reason: null } })}\n`)),
    zstdCompressSync(Buffer.from(`${line({ seq: 3, type: 'user/message', surfaceOp: 'append', data: { text: 'kept' } })}\n`)),
  ]
  const endBytes = Buffer.concat(endFrames)
  const endPath = join(fx.dsh, 'sessions', 'ws', 'sess-end', 'session.v4.jsonl.zstd')
  await mkdir(join(endPath, '..'), { recursive: true })
  await writeFile(endPath, endBytes)

  const toolPath = join(fx.dsh, 'sessions', 'ws', 'sess-tool', 'session.v4.jsonl.zstd')
  const toolBytes = zstdCompressSync(Buffer.from([
    line(header('sess-tool')),
    line({ seq: 0, type: 'system/message', surfaceOp: 'append', data: { message: {} } }),
    line({
      seq: 1,
      type: 'assistant/message',
      surfaceOp: 'append',
      source: { kind: 'plugin:local-recall-reminder' },
      data: { message: { content: [{ type: 'tool-call', id: '', name: '' }] } },
    }),
    line({ seq: 2, type: 'agent/inbox/spliced', data: { inserted: 'plain', note: SECRET } }),
  ].join('\n') + '\n'))
  await mkdir(join(toolPath, '..'), { recursive: true })
  await writeFile(toolPath, toolBytes)

  const before = await inspectSessionHome(fx.dsh)
  assert.equal(before.findings.some((item) => item.code === 'empty_tool_call' && item.plugin === 'dsh-local-recall'), true)
  assert.equal(before.findings.some((item) => item.code === 'string_splice' && item.repairable === false), true)
  assert.equal(before.byPlugin[0].sessions.length, 2)

  await assert.rejects(
    () => repairBrokenSessions({ tier: 'free', dshHome: fx.dsh, dataDir: fx.data, dek: Buffer.alloc(32) }),
    /Pro/,
  )
  assert.deepEqual(await readFile(recallPath), recallBytes)

  const { dek } = await establishKeys(fx.data, PASS)
  const result = await repairBrokenSessions({
    tier: 'pro',
    dek,
    dshHome: fx.dsh,
    agentsHome: fx.agents,
    dataDir: fx.data,
    skipLockCheck: true,
  })
  assert.equal(result.repaired, true)
  assert.match(result.verified, /dsh-session-format-v3-to-v4/)
  assert.match(result.snapshotId, /^snap_/)
  const corrupt = (await readdir(join(recallPath, '..'))).find((name) => name.includes('.corrupt-'))
  assert.ok(corrupt)
  assert.deepEqual(await readFile(join(recallPath, '..', corrupt)), recallBytes)
  const repaired = await readFile(recallPath)
  assert.notDeepEqual(repaired, recallBytes)
  const { zstdDecompressSync } = await import('node:zlib')
  const repairedFrames = framesOf(repaired)
  const text = repairedFrames.map((frame) => zstdDecompressSync(frame).toString('utf8')).join('')
  const first = zstdDecompressSync(repairedFrames[0]).toString('utf8')
  assert.equal(first.indexOf('\n'), first.length - 1)
  assert.equal(first.trim().startsWith('{'), true)
  const events = text.trim().split('\n').map((item) => JSON.parse(item)).filter((item) => item.type)
  assert.deepEqual(events.map((item) => item.type), [
    'turn/start',
    'step/start',
    'system/message',
    'user/message',
    'session/title',
    'session-log-deepseek/delivery-accepted',
    'user/message',
  ])
  assert.deepEqual(events.map((item) => item.seq), [0, 1, 2, 3, 4, 5, 6])
  assert.equal(events[3].source.kind, 'plugin:local-recall-reminder')
  assert.deepEqual(events[4].data.messageSeqs, [3, 2])
  assert.deepEqual(events[4].sourceEventSeqs, [3])
  assert.equal(events[5].data.throughSeq, 3)
  assert.equal(events[6].surfaceOp.startSeq, 2)
  assert.equal(events[6].surfaceOp.endSeq, 2)
  assert.deepEqual(events[6].sourceEventSeqs, [2])

  const endRepaired = await readFile(endPath)
  const endParts = framesOf(endRepaired)
  assert.equal(endParts.length, 3)
  assert.deepEqual(endParts[0], endFrames[0])
  assert.deepEqual(endParts[2], endFrames[2])
  assert.notDeepEqual(endParts[1], endFrames[1])
  const endText = (await import('node:zlib')).zstdDecompressSync(endParts[1]).toString('utf8')
  assert.equal(JSON.parse(endText).data.reason.kind, 'interrupted')
  const toolNow = await readFile(toolPath)
  assert.notDeepEqual(toolNow, toolBytes)
  const { zstdDecompressSync: decompressTool } = await import('node:zlib')
  const toolText = framesOf(toolNow).map((frame) => decompressTool(frame).toString('utf8')).join('')
  const toolEvents = toolText.trim().split('\n').map((item) => JSON.parse(item)).filter((item) => item.type)
  assert.equal(toolEvents[1].data.message.content[0].id, '')
  assert.equal(toolEvents[1].data.message.content[0].name, '')
  assert.equal(toolEvents[2].data.inserted, 'plain')
  const toolFirst = decompressTool(framesOf(toolNow)[0]).toString('utf8')
  assert.equal(toolFirst.indexOf('\n'), toolFirst.length - 1)

  const snap = await readFile(join(fx.data, 'snapshots', `${result.snapshotId}.json`))
  assert.equal(snap.includes(SECRET), false)
  const chunkRoot = join(fx.data, 'chunks')
  const buckets = await readdir(chunkRoot)
  for (const bucket of buckets) {
    const names = await readdir(join(chunkRoot, bucket))
    for (const name of names) {
      const chunk = await readFile(join(chunkRoot, bucket, name))
      assert.equal(chunk.includes(Buffer.from(SECRET)), false)
    }
  }

  const after = await inspectSessionHome(fx.dsh)
  assert.equal(after.findings.some((item) => item.code === 'unprotected_head' || item.code === 'empty_turn_end'), false)
  assert.equal(after.findings.some((item) => item.code === 'empty_tool_call'), true)

  const undone = await undoBrokenSessionRepair({
    tier: 'pro',
    dek,
    dshHome: fx.dsh,
    agentsHome: fx.agents,
    dataDir: fx.data,
    skipLockCheck: true,
  })
  assert.equal(undone.snapshotId, result.snapshotId)
  assert.deepEqual(await readFile(recallPath), recallBytes)
  assert.deepEqual(await readFile(endPath), endBytes)
  await rm(fx.root, { recursive: true, force: true })
})

test('a host restore rejection rolls the session back to the snapshot', async () => {
  const fx = await home()
  await plantHost(fx.dsh, 'export function restoreReleasedV4Artifact() { throw new Error("host restore rejected") }\n')
  const session = join(fx.dsh, 'sessions', 'ws', 'sess-end', 'session.v4.jsonl.zstd')
  await mkdir(join(session, '..'), { recursive: true })
  const original = zstdCompressSync(Buffer.from([
    line(header('sess-end')),
    line({ seq: 0, type: 'turn/end', data: { turn: 1, reason: null } }),
  ].join('\n') + '\n'))
  await writeFile(session, original)
  const { dek } = await establishKeys(fx.data, PASS)
  const result = await repairBrokenSessions({
    tier: 'pro',
    dek,
    dshHome: fx.dsh,
    agentsHome: fx.agents,
    dataDir: fx.data,
    skipLockCheck: true,
  })
  assert.equal(result.rolledBack, true)
  assert.equal(result.repaired, false)
  assert.match(result.snapshotId, /^snap_/)
  assert.deepEqual(await readFile(session), original)
  const names = await readdir(join(session, '..'))
  assert.equal(names.some((name) => name.includes('.corrupt-')), true)
  await rm(fx.root, { recursive: true, force: true })
})

test('repair does not keep a write when the host restore cannot be loaded', async () => {
  const fx = await home()
  const session = join(fx.dsh, 'sessions', 'ws', 'sess-end', 'session.v4.jsonl.zstd')
  await mkdir(join(session, '..'), { recursive: true })
  const original = zstdCompressSync(Buffer.from([
    line(header('sess-end')),
    line({ seq: 0, type: 'system/message', surfaceOp: 'append', data: { message: {} } }),
    line({ seq: 1, type: 'turn/end', data: { turn: 1, reason: null } }),
  ].join('\n') + '\n'))
  await writeFile(session, original)
  const { dek } = await establishKeys(fx.data, PASS)
  const result = await repairBrokenSessions({
    tier: 'pro',
    dek,
    dshHome: fx.dsh,
    agentsHome: fx.agents,
    dataDir: fx.data,
    skipLockCheck: true,
    env: {},
  })
  assert.equal(result.rolledBack, true)
  assert.equal(result.code, 'official_restore_missing')
  assert.deepEqual(await readFile(session), original)
  await rm(fx.root, { recursive: true, force: true })
})

test('guard and rescue exams stay read-only, and preflight blocks before install', async () => {
  const fx = await home()
  const dir = join(fx.dsh, 'sessions', 'ws', 'sess-recall')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from([
    line(header('sess-recall')),
    line({
      seq: 0,
      type: 'user/message',
      surfaceOp: 'append',
      source: { kind: 'plugin:local-recall-reminder' },
      data: { message: { content: SECRET } },
    }),
    line({ seq: 1, type: 'system/message', surfaceOp: 'append', data: { message: {} } }),
  ].join('\n') + '\n')))
  const plugin = join(fx.root, 'plugin')
  await mkdir(plugin, { recursive: true })
  await writeFile(join(plugin, 'index.js'), "ctx.on('agent/pre-step', () => session.append('user/message', {}))\n")
  const logs = []
  const errors = []
  const log = console.log
  const error = console.error
  console.log = (...args) => logs.push(args.map(String).join(' '))
  console.error = (...args) => errors.push(args.map(String).join(' '))
  try {
    const exam = await main(['node', 'undohaven', 'rescue', 'sessions', '--dsh-home', fx.dsh, '--data-dir', fx.data])
    assert.equal(exam, 1)
    const guardExam = await main(['node', 'undohaven', 'guard', 'sessions', '--dsh-home', fx.dsh, '--data-dir', fx.data])
    assert.equal(guardExam, 1)
    const blocked = await main(['node', 'undohaven', 'guard', 'preflight', plugin, '--dsh-home', fx.dsh, '--data-dir', fx.data])
    assert.equal(blocked, 1)
    const refused = await main(['node', 'undohaven', 'guard', 'repair', '--dsh-home', fx.dsh, '--data-dir', fx.data])
    assert.equal(refused, 4)
  } finally {
    console.log = log
    console.error = error
  }
  const printed = `${logs.join('\n')}\n${errors.join('\n')}`
  assert.match(printed, /dsh-local-recall/)
  assert.match(printed, /plugin:local-recall-reminder/)
  assert.equal(printed.includes(SECRET), false)
  assert.match(printed, /pro_required|Pro \/ Guard/)
  await rm(fx.root, { recursive: true, force: true })
})
