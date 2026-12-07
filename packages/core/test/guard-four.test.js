import assert from 'node:assert/strict'
import { chmod, link, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { main } from '../../cli/src/main.js'
import { createSnapshot, establishKeys, restoreSnapshot } from '../src/index.js'
import { foreignEventHits, preflightPlugin } from '../src/guard.js'
import {
  fateOfEvents,
  prepareGuardUpdate,
  resumeAfterGuardUpdate,
} from '../src/guard-update.js'
import { inspectZstd } from '../src/session.js'
import { inspectSessionHome, repairBrokenSessions } from '../src/session-repair.js'
import { createFileSnapshot, restoreFileSnapshot } from '../src/filesnap.js'

const PASS = 'correct horse battery'
const SECRET = 'SECRET_TOKEN_DO_NOT_PRINT'
const PRUNED = 'PRUNED_TOOL_TEXT'
const HOST_TURN = `
export function restoreReleasedV4Artifact(artifact) {
  let turn = false
  for (const [index, event] of artifact.events.entries()) {
    if (event.seq !== index) throw new Error('format v4 event is not dense')
    if (event.type === 'turn/end' && (event.data == null || event.data.reason == null || typeof event.data.reason.kind !== 'string')) {
      throw new Error("Cannot read properties of null (reading 'kind')")
    }
    if (event.type === 'turn/start') turn = true
    else if (event.type === 'turn/end') turn = false
    else if (event.type === 'tool/result' && !turn) throw new Error('tool/result is outside an open turn')
  }
  return artifact
}
`

function header(id, extra = {}) {
  return { version: 4, id, createdAt: 1, isSeeded: false, delegationDepth: 0, cwd: '/work', ...extra }
}

function line(value) {
  return JSON.stringify(value)
}

async function writeJson(file, value) {
  await mkdir(join(file, '..'), { recursive: true })
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`)
}

async function plantHost(dsh, source = HOST_TURN) {
  const dir = join(dsh, 'profiles', 'web', 'node_modules', '@deepseek-ai', 'dsh-session-format-v3-to-v4')
  await mkdir(join(dir, 'lib'), { recursive: true })
  await writeFile(join(dir, 'package.json'), `${JSON.stringify({ type: 'module', main: './lib/index.js' })}\n`)
  await writeFile(join(dir, 'lib', 'index.js'), source)
}

async function home() {
  const root = await mkdtemp(join(tmpdir(), 'uh-four-'))
  const dsh = join(root, 'dsh')
  const data = join(root, 'data')
  const agents = join(root, 'agents')
  await mkdir(join(dsh, 'profiles', 'web', 'node_modules', 'dsh-skill-cmd'), { recursive: true })
  await mkdir(agents, { recursive: true })
  await writeJson(join(dsh, 'profiles', 'web', 'package.json'), {
    dependencies: { 'dsh-skill-cmd': '1.0.0' },
  })
  await writeJson(join(dsh, 'profiles', 'web', 'node_modules', 'dsh-skill-cmd', 'package.json'), {
    name: 'dsh-skill-cmd',
    version: '1.0.0',
    keywords: ['dsh-plugin'],
  })
  await writeFile(join(dsh, 'profiles', 'web', 'node_modules', 'dsh-skill-cmd', 'index.js'), [
    "inv.agent.session.append('skill-cmd/run', { name: 'kj' })",
    "session.append('command/run', { name: 'ok' })",
    "session.append('notes/local', { x: 1 }, { ignorable: true })",
  ].join('\n'))
  return { root, dsh, data, agents }
}

function eventsOf(buf) {
  const info = inspectZstd(buf)
  const text = info.frames.map((frame) => zstdDecompressSync(Buffer.from(buf.subarray(frame.start, frame.end))).toString('utf8')).join('')
  return text.trim().split('\n').filter(Boolean).map((item) => JSON.parse(item)).filter((item) => item.type)
}

test('preflight flags a foreign session.append in red and ignores framework and ignorable types', async () => {
  const foreign = [
    "inv.agent.session.append('skill-cmd/run', { name: 'kj' })",
    "session.append('command/run', { commandId: 'ok' })",
    "session.append('notes/local', { x: 1 }, { ignorable: true })",
    'session.append(`custom/${name}`, {})',
  ].join('\n')
  const hits = foreignEventHits(foreign)
  assert.deepEqual(hits.map((hit) => hit.type), ['skill-cmd/run', '*'])
  assert.equal(foreignEventHits("session.append('user/message', {})").length, 0)
  const root = await mkdtemp(join(tmpdir(), 'uh-red-'))
  const bad = join(root, 'bad')
  const good = join(root, 'good')
  await mkdir(bad, { recursive: true })
  await mkdir(good, { recursive: true })
  await writeFile(join(bad, 'index.js'), "session.append('skill-cmd/run', { name: 'kj' })\n")
  await writeFile(join(good, 'index.js'), "session.append('command/run', { name: 'ok' })\n")
  const blocked = await preflightPlugin(bad)
  assert.equal(blocked.block, true)
  assert.equal(blocked.level, 'red')
  assert.equal(blocked.pattern, 'foreign-event-append')
  assert.match(blocked.en, /Red:/)
  assert.match(blocked.zh, /红/)
  assert.equal((await preflightPlugin(good)).block, false)
  await rm(root, { recursive: true, force: true })
})

test('checkup attributes an unknown event type to the plugin that appends it', async () => {
  const fx = await home()
  const dir = join(fx.dsh, 'sessions', 'ws', 'sess-foreign')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from([
    line(header('sess-foreign')),
    line({ seq: 0, type: 'turn/start', data: { turn: 1 } }),
    line({ seq: 1, type: 'skill-cmd/run', data: { name: 'kj', note: SECRET } }),
    line({ seq: 2, type: 'widget/ping', source: { kind: 'plugin:skill-cmd-extra' }, data: { n: 1 } }),
    line({ seq: 3, type: 'command/run', data: { name: 'ok' } }),
    line({ seq: 4, type: 'notes/local', ignorable: true, data: { text: SECRET } }),
    line({ seq: 5, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }),
  ].join('\n') + '\n')))
  const report = await inspectSessionHome(fx.dsh)
  const skill = report.findings.find((item) => item.type === 'skill-cmd/run')
  const widget = report.findings.find((item) => item.type === 'widget/ping')
  assert.equal(skill.code, 'foreign_event')
  assert.equal(skill.repairable, false)
  assert.equal(skill.plugin, 'dsh-skill-cmd')
  assert.equal(widget.plugin, 'dsh-skill-cmd')
  assert.equal(widget.sourceKind, 'plugin:skill-cmd-extra')
  assert.equal(report.findings.some((item) => item.type === 'command/run' || item.type === 'notes/local'), false)
  assert.equal(JSON.stringify(report).includes(SECRET), false)
  assert.equal(report.byPlugin.some((item) => item.plugin === 'dsh-skill-cmd'), true)
  await rm(fx.root, { recursive: true, force: true })
})

test('repair rewrites a tool/result outside a turn without moving seq or time', async () => {
  const fx = await home()
  await plantHost(fx.dsh)
  const frameA = [
    line(header('sess-prune')),
    line({ seq: 0, type: 'system/message', surfaceOp: 'append', data: { message: {} } }),
    line({ seq: 1, type: 'turn/start', time: 10, data: { turn: 1 } }),
    line({ seq: 2, type: 'step/start', data: { turn: 1, step: 1 } }),
    line({
      seq: 3,
      type: 'tool/result',
      time: 11,
      surfaceOp: 'append',
      data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'kept-inside' }] } },
    }),
    line({ seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }),
  ].join('\n') + '\n'
  const frameB = [
    line({ seq: 5, type: 'compaction/prune', data: { shadowedSeqs: [3], shadowedRange: { start: 3, end: 3 } } }),
    line({
      seq: 6,
      type: 'tool/result',
      time: 12,
      sourceEventSeqs: [3],
      surfaceOp: { op: 'replace', startSeq: 3, endSeq: 3 },
      data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: PRUNED }] } },
    }),
    line({ seq: 7, type: 'turn/start', time: 13, data: { turn: 2 } }),
  ].join('\n') + '\n'
  const rawA = zstdCompressSync(Buffer.from(frameA))
  const rawB = zstdCompressSync(Buffer.from(frameB))
  const original = Buffer.concat([rawA, rawB])
  const session = join(fx.dsh, 'sessions', 'ws', 'sess-prune', 'session.v4.jsonl.zstd')
  await mkdir(join(session, '..'), { recursive: true })
  await writeFile(session, original)
  const outside = join(fx.root, 'outside-log')
  await link(session, outside)

  const before = await inspectSessionHome(fx.dsh)
  const hit = before.findings.find((item) => item.code === 'outside_turn')
  assert.equal(hit.seq, 6)
  assert.equal(hit.repairable, true)
  assert.equal(before.findings.filter((item) => item.code === 'outside_turn').length, 1)

  const { dek } = await establishKeys(fx.data, PASS)
  await assert.rejects(
    () => repairBrokenSessions({ tier: 'free', dshHome: fx.dsh, dataDir: fx.data, dek }),
    /Pro/,
  )
  assert.deepEqual(await readFile(session), original)

  const result = await repairBrokenSessions({
    tier: 'pro',
    dek,
    dshHome: fx.dsh,
    agentsHome: fx.agents,
    dataDir: fx.data,
    skipLockCheck: true,
  })
  assert.equal(result.repaired, true)
  assert.equal(result.rolledBack, false)
  assert.match(result.verified, /dsh-session-format-v3-to-v4/)
  assert.ok(result.files[0].actions.includes('outside_turn'))
  const names = await readdir(join(session, '..'))
  const corrupt = names.find((name) => name.includes('.corrupt-'))
  assert.ok(corrupt)
  assert.deepEqual(await readFile(join(session, '..', corrupt)), original)
  assert.equal((await readFile(outside)).equals(original), true)
  const repaired = await readFile(session)
  const frames = inspectZstd(repaired).frames
  assert.equal(frames.length, 2)
  assert.deepEqual(Buffer.from(repaired.subarray(frames[0].start, frames[0].end)), rawA)
  const rows = eventsOf(repaired)
  assert.equal(rows[6].type, 'session/title')
  assert.equal(rows[6].seq, 6)
  assert.equal(rows[6].time, 12)
  assert.deepEqual(rows[6].data, { messageSeqs: [] })
  assert.equal(rows[6].surfaceOp, undefined)
  assert.equal(rows[3].type, 'tool/result')
  assert.equal(rows[5].type, 'compaction/prune')
  assert.equal(JSON.stringify(rows).includes(PRUNED), false)
  assert.equal(zstdDecompressSync(rawB).toString('utf8').includes(PRUNED), true)
  const after = await inspectSessionHome(fx.dsh)
  assert.equal(after.findings.some((item) => item.code === 'outside_turn'), false)

  const undone = await (await import('../src/session-repair.js')).undoBrokenSessionRepair({
    tier: 'pro',
    dek,
    dshHome: fx.dsh,
    agentsHome: fx.agents,
    dataDir: fx.data,
    skipLockCheck: true,
  })
  assert.equal(undone.snapshotId, result.snapshotId)
  assert.deepEqual(await readFile(session), original)
  await rm(fx.root, { recursive: true, force: true })
})

test('a host rejection of the outside-turn repair rolls the session back', async () => {
  const fx = await home()
  await plantHost(fx.dsh, 'export function restoreReleasedV4Artifact() { throw new Error("host restore rejected") }\n')
  const session = join(fx.dsh, 'sessions', 'ws', 'sess-prune', 'session.v4.jsonl.zstd')
  await mkdir(join(session, '..'), { recursive: true })
  const original = zstdCompressSync(Buffer.from([
    line(header('sess-prune')),
    line({ seq: 0, type: 'turn/start', data: { turn: 1 } }),
    line({ seq: 1, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }),
    line({ seq: 2, type: 'tool/result', time: 4, surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 }, data: { turn: 1, step: 1, message: {} } }),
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
  assert.deepEqual(await readFile(session), original)
  await rm(fx.root, { recursive: true, force: true })
})

test('restore unlinks a hard link before writing and skips one it cannot unlink', async () => {
  const root = await mkdtemp(join(tmpdir(), 'uh-link-'))
  const dsh = join(root, 'dsh')
  const data = join(root, 'data')
  const agents = join(root, 'agents')
  const skillDir = join(dsh, 'skills', 'demo')
  const skill = join(skillDir, 'SKILL.md')
  const outside = join(root, 'outside.md')
  await mkdir(skillDir, { recursive: true })
  await mkdir(agents, { recursive: true })
  await writeFile(skill, 'version-a')
  const { dek } = await establishKeys(data, PASS)
  const snap = await createSnapshot({
    dataDir: data,
    dshHome: dsh,
    agentsHome: agents,
    dek,
    includeCredentials: false,
    cloud: null,
  })
  await writeFile(skill, 'version-b')
  await link(skill, outside)
  const restored = await restoreSnapshot({
    dataDir: data,
    dshHome: dsh,
    agentsHome: agents,
    id: snap.id,
    dek,
    skipLockCheck: true,
    skipSafety: true,
    cloud: null,
  })
  assert.equal(await readFile(skill, 'utf8'), 'version-a')
  assert.equal(await readFile(outside, 'utf8'), 'version-b')
  assert.equal(restored.hardLinks.some((item) => item.released), true)

  await writeFile(skill, 'version-c')
  const again = join(root, 'again.md')
  await link(skill, again)
  await chmod(skillDir, 0o555)
  try {
    const skipped = await restoreSnapshot({
      dataDir: data,
      dshHome: dsh,
      agentsHome: agents,
      id: snap.id,
      dek,
      skipLockCheck: true,
      skipSafety: true,
      cloud: null,
    })
    assert.equal(await readFile(skill, 'utf8'), 'version-c')
    assert.equal(await readFile(again, 'utf8'), 'version-c')
    assert.equal(skipped.hardLinks.some((item) => item.skipped && item.nlink > 1), true)
  } finally {
    await chmod(skillDir, 0o755)
  }

  const fileSnap = await createFileSnapshot({
    dataDir: data,
    dek,
    files: [{ root: 'dsh', rel: 'skills/demo/SKILL.md', abs: skill, mode: 0o644 }],
  })
  await writeFile(skill, 'version-d')
  const linked = join(root, 'file-snap.md')
  await link(skill, linked)
  const put = await restoreFileSnapshot({
    dataDir: data,
    dek,
    id: fileSnap.id,
    dest: { dsh },
  })
  assert.equal(await readFile(skill, 'utf8'), 'version-c')
  assert.equal(await readFile(linked, 'utf8'), 'version-d')
  assert.equal(put.hardLinks.some((item) => item.released), true)
  await rm(root, { recursive: true, force: true })
})

test('guard update waits for idle, records a cutoff, and does not resume a stopped or looping turn', async () => {
  const fx = await home()
  const live = join(fx.dsh, 'sessions', 'ws', 'sess-live', 'session.v4.jsonl')
  const child = join(fx.dsh, 'sessions', 'ws', 'sess-child', 'session.v4.jsonl')
  await mkdir(join(live, '..'), { recursive: true })
  await mkdir(join(child, '..'), { recursive: true })
  const openLive = [
    line(header('sess-live')),
    line({ seq: 0, type: 'turn/start', data: { turn: 4 } }),
    line({ seq: 1, type: 'tool/result', data: { message: { content: [{ type: 'text', text: SECRET }] } } }),
  ].join('\n') + '\n'
  await writeFile(live, openLive)
  await writeFile(child, [
    line(header('sess-child', { delegationDepth: 1, parentSession: 'sess-live' })),
    line({ seq: 0, type: 'turn/start', data: { turn: 2 } }),
  ].join('\n') + '\n')

  let closed = false
  const waited = await prepareGuardUpdate({
    dshHome: fx.dsh,
    dataDir: fx.data,
    timeoutMs: 1000,
    intervalMs: 5,
    sleep: async () => {
      if (closed) return
      closed = true
      await writeFile(live, [
        line(header('sess-live')),
        line({ seq: 0, type: 'turn/start', data: { turn: 4 } }),
        line({ seq: 1, type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } }),
      ].join('\n') + '\n')
      await writeFile(child, [
        line(header('sess-child', { delegationDepth: 1, parentSession: 'sess-live' })),
        line({ seq: 0, type: 'turn/start', data: { turn: 2 } }),
        line({ seq: 1, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } }),
      ].join('\n') + '\n')
    },
  })
  assert.equal(waited.idle, true)
  assert.equal(waited.turns.length, 0)
  assert.equal(closed, true)

  await writeFile(live, openLive)
  await writeFile(child, [
    line(header('sess-child', { delegationDepth: 1, parentSession: 'sess-live' })),
    line({ seq: 0, type: 'turn/start', data: { turn: 2 } }),
  ].join('\n') + '\n')
  const recorded = await prepareGuardUpdate({
    dshHome: fx.dsh,
    dataDir: fx.data,
    timeoutMs: 0,
  })
  assert.equal(recorded.idle, false)
  assert.equal(recorded.turns.length, 2)
  await writeFile(live, [
    line(header('sess-live')),
    line({ seq: 0, type: 'turn/start', data: { turn: 4 } }),
    line({ seq: 1, type: 'tool/result', data: { message: { content: [{ type: 'text', text: SECRET }] } } }),
    line({ seq: 2, type: 'turn/end', data: { turn: 4, reason: { kind: 'interrupted' } } }),
  ].join('\n') + '\n')
  await writeFile(child, [
    line(header('sess-child', { delegationDepth: 1, parentSession: 'sess-live' })),
    line({ seq: 0, type: 'turn/start', data: { turn: 2 } }),
    line({ seq: 1, type: 'turn/end', data: { turn: 2, reason: { kind: 'aborted', reason: { kind: 'disposed' } } } }),
  ].join('\n') + '\n')
  const sent = []
  const resumed = await resumeAfterGuardUpdate({
    dshHome: fx.dsh,
    dataDir: fx.data,
    send: async (item) => sent.push(item),
  })
  assert.equal(resumed.prompts.length, 2)
  assert.equal(sent.length, 2)
  const rootPrompt = resumed.prompts.find((item) => item.sessionId === 'sess-live')
  const childPrompt = resumed.prompts.find((item) => item.sessionId === 'sess-child')
  assert.equal(rootPrompt.child, false)
  assert.match(rootPrompt.prompt, /still running/)
  assert.equal(childPrompt.child, true)
  assert.match(childPrompt.prompt, /sess-live/)
  assert.match(childPrompt.prompt, /do not hand it the same task/)
  assert.equal(JSON.stringify(resumed).includes(SECRET), false)
  assert.equal(fateOfEvents([
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } },
  ]), 'stopped')

  await writeFile(live, [
    line(header('sess-live')),
    line({ seq: 0, type: 'turn/start', data: { turn: 9 } }),
    line({ seq: 1, type: 'turn/end', data: { turn: 9, reason: { kind: 'aborted', reason: { kind: 'cancelled' } } } }),
  ].join('\n') + '\n')
  await prepareGuardUpdate({ dshHome: fx.dsh, dataDir: fx.data, timeoutMs: 0 })
  await writeFile(live, openLive)
  const stopped = await prepareGuardUpdate({ dshHome: fx.dsh, dataDir: fx.data, timeoutMs: 0 })
  assert.equal(stopped.turns.some((item) => item.sessionId === 'sess-live'), true)
  await writeFile(live, [
    line(header('sess-live')),
    line({ seq: 0, type: 'turn/start', data: { turn: 4 } }),
    line({ seq: 1, type: 'turn/end', data: { turn: 4, reason: { kind: 'aborted', reason: 'user' } } }),
  ].join('\n') + '\n')
  const quiet = await resumeAfterGuardUpdate({ dshHome: fx.dsh, dataDir: fx.data })
  assert.equal(quiet.prompts.some((item) => item.sessionId === 'sess-live'), false)

  await writeFile(child, [
    line(header('sess-child', { delegationDepth: 1, parentSession: 'sess-live' })),
    line({ seq: 0, type: 'turn/start', data: { turn: 3 } }),
  ].join('\n') + '\n')
  for (let i = 0; i < 3; i += 1) {
    await prepareGuardUpdate({ dshHome: fx.dsh, dataDir: fx.data, timeoutMs: 0 })
    await resumeAfterGuardUpdate({ dshHome: fx.dsh, dataDir: fx.data })
  }
  await prepareGuardUpdate({ dshHome: fx.dsh, dataDir: fx.data, timeoutMs: 0 })
  const looped = await resumeAfterGuardUpdate({ dshHome: fx.dsh, dataDir: fx.data })
  assert.equal(looped.prompts.some((item) => item.sessionId === 'sess-child'), false)
  assert.equal(looped.skipped.some((item) => item.sessionId === 'sess-child' && item.reason === 'loop'), true)

  const logs = []
  const log = console.log
  console.log = (...args) => logs.push(args.map(String).join(' '))
  try {
    const update = await main(['node', 'undohaven', 'guard', 'update', '--wait', '0', '--dsh-home', fx.dsh, '--data-dir', fx.data])
    assert.equal(update, 2)
    const resume = await main(['node', 'undohaven', 'guard', 'resume', '--dsh-home', fx.dsh, '--data-dir', fx.data])
    assert.equal(resume, 0)
    const red = await main(['node', 'undohaven', 'guard', 'preflight', join(fx.dsh, 'profiles', 'web', 'node_modules', 'dsh-skill-cmd'), '--dsh-home', fx.dsh, '--data-dir', fx.data])
    assert.equal(red, 1)
  } finally {
    console.log = log
  }
  const printed = logs.join('\n')
  assert.match(printed, /Red:|红/)
  assert.equal(printed.includes(SECRET), false)
  await rm(fx.root, { recursive: true, force: true })
})
