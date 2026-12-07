import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { main } from '../../cli/src/main.js'
import { routeGuardRepair, routeGuardUndo } from '../src/guard-route.js'

async function run(argv) {
  const logs = []
  const errors = []
  const log = console.log
  const error = console.error
  console.log = (...args) => { logs.push(args.map(String).join(' ')) }
  console.error = (...args) => { errors.push(args.map(String).join(' ')) }
  try {
    const code = await main(argv)
    return { code, out: `${logs.join('\n')}\n${errors.join('\n')}` }
  } finally {
    console.log = log
    console.error = error
  }
}

test('guard repair and undo route between v4 first aid and a repeated 400', async () => {
  assert.deepEqual(routeGuardRepair({ positionals: ['repair'] }), { kind: 'sessions', sessionId: undefined })
  assert.deepEqual(
    routeGuardRepair({ positionals: ['repair'], flags: { session: 'sess-a' } }),
    { kind: 'sessions', sessionId: 'sess-a' },
  )
  assert.equal(routeGuardRepair({ positionals: ['repair', '400'], flags: { session: 'sess-a' } }).kind, 'poison')
  assert.equal(routeGuardRepair({ positionals: ['repair'], flags: { session: 'sess-a', error: '400 x' } }).kind, 'poison')
  assert.equal(routeGuardRepair({ positionals: ['repair'], flags: { session: 'sess-a', force: true } }).kind, 'poison')
  assert.equal(routeGuardUndo({ positionals: ['undo'] }), null)
  assert.equal(routeGuardUndo({ positionals: ['undo'], poisonAt: 10 }), 'poison')
  assert.equal(routeGuardUndo({ positionals: ['undo'], sessionAt: 20 }), 'sessions')
  assert.equal(routeGuardUndo({ positionals: ['undo'], poisonAt: 30, sessionAt: 20 }), 'poison')
  assert.equal(routeGuardUndo({ positionals: ['undo'], poisonAt: 10, sessionAt: 40 }), 'sessions')
  assert.equal(routeGuardUndo({ positionals: ['undo', '400'], poisonAt: 1, sessionAt: 99 }), 'poison')
  assert.equal(routeGuardUndo({ positionals: ['undo', 'sessions'], poisonAt: 99, sessionAt: 1 }), 'sessions')
  assert.equal(routeGuardRepair({ positionals: ['repair', 'quarantine'], flags: { session: 'sess-a' } }).kind, 'quarantine')
  assert.equal(routeGuardRepair({ positionals: ['repair'], flags: { session: 'sess-a', error: '422 missing field `role`' } }).kind, 'quarantine')
  assert.equal(routeGuardRepair({ positionals: ['repair'], flags: { session: 'sess-a', error: '400 unexpected end of hex escape' } }).kind, 'poison')
  assert.equal(routeGuardUndo({ positionals: ['undo', 'quarantine'] }), 'quarantine')
  assert.equal(routeGuardUndo({ positionals: ['undo'], poisonAt: 10, sessionAt: 20, quarantineAt: 30 }), 'quarantine')

  const root = await mkdtemp(join(tmpdir(), 'hhy-route-'))
  const dsh = join(root, 'dsh')
  const data = join(root, 'data')
  await mkdir(dsh, { recursive: true })
  await mkdir(data, { recursive: true })
  const argv = (...args) => ['node', 'undohaven', ...args, '--dsh-home', dsh, '--data-dir', data, '--json']

  const help = await run(['node', 'undohaven', 'help'])
  assert.equal(help.code, 0)
  assert.match(help.out, /guard preflight <plugin-dir>/)
  assert.match(help.out, /guard repair \[--session <id>\]/)
  assert.match(help.out, /guard repair 400 --session <id>/)
  assert.match(help.out, /guard undo \[400\|sessions\|quarantine\]/)
  assert.match(help.out, /guard repair quarantine --session <id>/)

  const bare = await run(argv('guard', 'repair'))
  assert.equal(bare.code, 4)
  assert.match(bare.out, /pro_required/)
  assert.match(bare.out, /read-only|只读体检/)

  const repeated = await run(argv('guard', 'repair', '400'))
  assert.equal(repeated.code, 1)
  assert.match(repeated.out, /need_session/)
  assert.match(repeated.out, /guard repair 400/)

  const empty = await run(argv('guard', 'undo'))
  assert.equal(empty.code, 1)
  assert.match(empty.out, /nothing_to_undo/)

  await writeFile(join(data, 'repair-undo.json'), JSON.stringify({
    snapshotId: 'snap_poison',
    sessionId: 'sess-a',
    at: '2026-01-01T00:00:00.000Z',
  }))
  await writeFile(join(data, 'session-repair-undo.json'), JSON.stringify({
    repairs: [{ snapshotId: 'snap_v4', at: '2026-02-01T00:00:00.000Z', undone: false, sessionIds: ['sess-a'] }],
  }))
  const newerV4 = await run(argv('guard', 'undo'))
  assert.equal(newerV4.code, 4)
  assert.match(newerV4.out, /pro_required/)

  const explicitPoison = await run(argv('guard', 'undo', '400'))
  assert.equal(explicitPoison.code, 1)
  assert.match(explicitPoison.out, /need_passphrase|UNDOHAVEN_PASSPHRASE|口令/)
  assert.doesNotMatch(explicitPoison.out, /pro_required/)

  await rm(root, { recursive: true, force: true })
})
