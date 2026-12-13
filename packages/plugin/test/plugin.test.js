import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { establishKeys, listSnapshots } from 'undohaven-core'
import { Config, bindConnection, createRuntime, mount, peekConnection } from '../index.js'
import { TOKEN_HEADER } from '../route-guard.js'

const PASSPHRASE = 'correct horse battery'

function fakeConnection() {
  const routes = []
  return {
    routes,
    fetch: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
  }
}

test('settings schema defaults are volatile', () => {
  const result = Config['~standard'].validate({})
  assert.equal(typeof result.value.intervalHours.get, 'function')
  assert.equal(result.value.intervalHours.get(), 6)
  assert.equal(result.value.snapshotOnStart.get(), true)
})

test('plugin pins the previous runtime version and serves loopback routes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hhy-plugin-'))
  const dsh = join(root, 'dsh')
  const agents = join(root, 'agents')
  const data = join(root, 'data')
  await mkdir(join(dsh, 'skills'), { recursive: true })
  await mkdir(agents, { recursive: true })
  await writeFile(join(dsh, 'skills', 'SKILL.md'), 'keep-me')
  await establishKeys(data, PASSPHRASE)
  const env = { UNDOHAVEN_DSH_BASE_VERSION: '1.0.0', UNDOHAVEN_DSH_VERSION: '1.0.0' }
  const webHits = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    webServer: { register(route) { webHits.push(route); return () => {} } },
    connection: fakeConnection(),
  }
  const runtime = createRuntime(ctx, { snapshotOnStart: true, snapshotOnDispose: false, intervalHours: 6 }, {
    dataDir: data,
    dshHome: dsh,
    agentsHome: agents,
    env,
    intervalMs: 10 ** 9,
  })
  await runtime.boot()
  env.UNDOHAVEN_DSH_BASE_VERSION = '2.0.0'
  env.UNDOHAVEN_DSH_VERSION = '2.0.0'
  const second = await runtime.boot()
  assert.equal(second.pinned.kind, 'pre-upgrade')
  const rows = await listSnapshots({ dataDir: data })
  assert.ok(rows.some((row) => row.dshBaseVersion === '1.0.0' && row.kind === 'pre-upgrade'))
  const unmount = mount(ctx.connection, runtime)
  assert.equal(webHits.length, 0)
  assert.ok(ctx.connection.routes.some((route) => route.path === '/api/undohaven/status' && route.methods.includes('GET')))
  const tokenFile = join(data, 'route-token')
  const tokenStat = await stat(tokenFile)
  assert.equal(tokenStat.mode & 0o777, 0o600)
  const token = (await readFile(tokenFile, 'utf8')).trim()
  const local = (url, init = {}) => new Request(url, {
    ...init,
    headers: { origin: 'http://127.0.0.1', [TOKEN_HEADER]: token, ...(init.headers || {}) },
  })
  const blocked = await ctx.connection.routes.find((route) => route.path === '/api/undohaven/status').fetch(new Request('http://127.0.0.1/api/undohaven/status', {
    headers: { origin: 'https://evil.example', [TOKEN_HEADER]: token },
  }))
  assert.equal(blocked.status, 403)
  const missing = await ctx.connection.routes.find((route) => route.path === '/api/undohaven/status').fetch(local('http://127.0.0.1/api/undohaven/status', {
    headers: { [TOKEN_HEADER]: '' },
  }))
  assert.equal(missing.status, 403)
  const status = await ctx.connection.routes.find((route) => route.path === '/api/undohaven/status').fetch(local('http://127.0.0.1/api/undohaven/status'))
  assert.equal(status.status, 200)
  assert.equal((await status.json()).unlocked, true)
  const bare = mount(null, runtime)
  assert.equal(typeof bare, 'function')
  bare()
  const skipped = mount({ fetch: {} }, runtime)
  skipped()
  assert.equal(webHits.length, 0)
  const plan = await ctx.connection.routes.find((route) => route.path === '/api/undohaven/restore-plan').fetch(local('http://127.0.0.1/api/undohaven/restore-plan', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'snap_abc', scope: 'sessions' }),
  }))
  const planBody = await plan.json()
  assert.match(planBody.command, /undohaven restore --to snap_abc --scope sessions/)
  assert.match(planBody.zh, /退出/)
  const tasks = await ctx.connection.routes.find((route) => route.path === '/api/undohaven/restore-plan').fetch(local('http://127.0.0.1/api/undohaven/restore-plan', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'snap_abc', scope: 'tasks' }),
  }))
  assert.match((await tasks.json()).command, /--scope tasks$/)
  const one = await ctx.connection.routes.find((route) => route.path === '/api/undohaven/restore-plan').fetch(local('http://127.0.0.1/api/undohaven/restore-plan', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'snap_abc', scope: 'session', session: 'sess-1' }),
  }))
  assert.match((await one.json()).command, /--scope session --session sess-1/)
  unmount()
  await runtime.shutdown()
  await rm(root, { recursive: true, force: true })
})

test('startup prompts when the profile patch was moved aside', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hhy-wipe-'))
  const dsh = join(root, 'dsh')
  const data = join(root, 'data')
  const profile = join(dsh, 'profiles', 'desktop')
  await mkdir(profile, { recursive: true })
  await writeFile(join(profile, 'cordis.patch.yml.bak-1730000000000'), '- id: locale\n  config:\n    preference: zh-CN\n')
  await writeFile(join(profile, 'cordis.patch.yml'), '[]\n')
  await establishKeys(data, PASSPHRASE)
  const ctx = { logger: { info() {}, warn() {}, error() {} }, connection: fakeConnection() }
  const runtime = createRuntime(ctx, { snapshotOnStart: false, snapshotOnDispose: false }, {
    dataDir: data,
    dshHome: dsh,
    env: {},
    pollMs: 10 ** 9,
  })
  await runtime.boot()
  const prompts = JSON.parse(await readFile(join(data, 'prompts.json'), 'utf8'))
  assert.match(prompts.profileWipe.zh, /你的设置被官方救援移走了/)
  assert.match(prompts.profileWipe.command, /guard config-restore --profile desktop/)
  mount(ctx.connection, runtime)
  const statusRoute = ctx.connection.routes.find((route) => route.path === '/api/undohaven/status')
  const token = (await readFile(join(data, 'route-token'), 'utf8')).trim()
  const status = await statusRoute.fetch(new Request('http://127.0.0.1/api/undohaven/status', {
    headers: { origin: 'http://127.0.0.1', 'x-undohaven-token': token },
  }))
  const body = await status.json()
  assert.match(body.profileWipe.en, /unofficial third-party/i)
  await runtime.shutdown()
  await rm(root, { recursive: true, force: true })
})

test('client bundle registers a settings tab', async () => {
  const code = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  const registered = []
  const react = {
    createElement(type, props, ...children) { return { type, props, children } },
    useState(initial) { return [initial, () => {}] },
    useEffect() {},
  }
  const sandbox = {
    console,
    fetch: async () => ({ json: async () => ({ snapshots: [] }) }),
    __ModuleLoader__: { load(reg) { sandbox.registration = reg } },
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(code, sandbox, { filename: 'client.js' })
  const plugin = sandbox.registration.factory((id) => {
    if (id === 'react') return react
    throw new Error(id)
  })
  assert.equal(plugin.inject.length, 1)
  assert.equal(plugin.inject[0], 'slots')
  const ctx = {
    slots: {
      inject(name, fn) {
        assert.equal(name, 'settings.section')
        fn()
      },
      register(meta, component) {
        registered.push(meta)
        assert.equal(meta.name, 'settings.section')
        assert.equal(typeof component, 'function')
        component({ close() {} })
      },
    },
  }
  plugin.apply(ctx)
  assert.equal(registered[0].id, 'undohaven')
  assert.match(registered[0].label, /后悔药/)
  assert.match(code, /fetch\('\/api\/undohaven\/token'\)/)
  assert.match(code, /Restore only scheduled tasks/)
  assert.match(code, /Restore this session/)
  assert.match(code, /undohaven guard undo/)
  assert.equal(code.includes("name: 'settings.plugins.tab'"), false)
  assert.match(code, /name: 'settings.section'/)
})

function strictConnection(extra = {}) {
  return Object.defineProperty({ ...extra }, 'connection', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('cannot get property "connection" without inject')
    },
  })
}

test('peekConnection reads a strict cordis context without throwing', () => {
  const connection = fakeConnection()
  const ctx = strictConnection({
    reflect: {
      get(name, required) {
        assert.equal(name, 'connection')
        assert.equal(required, false)
        return connection
      },
    },
  })
  assert.throws(() => ctx.connection, /cannot get property "connection" without inject/)
  assert.equal(peekConnection(ctx), connection)
  assert.equal(peekConnection(strictConnection()), undefined)
  assert.equal(peekConnection(null), undefined)
})

test('bindConnection mounts from a strict context and keeps a missing service optional', () => {
  const connection = fakeConnection()
  const mounted = []
  const reflected = strictConnection({
    reflect: { get() { return connection } },
    inject() { throw new Error('inject should not run when connection is already available') },
  })
  const stop = bindConnection(reflected, (host) => {
    mounted.push(host)
    return () => mounted.push('stopped')
  })
  assert.equal(mounted.length, 1)
  assert.equal(mounted[0], connection)
  stop()
  assert.equal(mounted[1], 'stopped')

  let injected = 0
  const absent = strictConnection({
    inject(names, fn) {
      injected += 1
      assert.deepEqual(names, ['connection'])
      fn({ connection })
    },
  })
  const stopInject = bindConnection(absent, (host) => {
    mounted.push(host)
    return () => {}
  })
  assert.equal(injected, 1)
  assert.equal(mounted.at(-1), connection)
  stopInject()

  const broken = strictConnection({
    inject() { throw new Error('service connection is not available') },
  })
  const stopBroken = bindConnection(broken, () => {
    throw new Error('should not mount')
  })
  assert.equal(typeof stopBroken, 'function')
  stopBroken()
})

test('guard update route records an open turn and the next boot prompts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hhy-guard-update-'))
  const dsh = join(root, 'dsh')
  const agents = join(root, 'agents')
  const data = join(root, 'data')
  const session = join(dsh, 'sessions', 'ws', 'sess-live', 'session.v4.jsonl')
  await mkdir(join(session, '..'), { recursive: true })
  await mkdir(agents, { recursive: true })
  const secret = 'SECRET_TOKEN_DO_NOT_PRINT'
  const open = [
    JSON.stringify({ version: 4, id: 'sess-live', createdAt: 1, delegationDepth: 0 }),
    JSON.stringify({ seq: 0, type: 'turn/start', data: { turn: 1 } }),
    JSON.stringify({ seq: 1, type: 'tool/result', data: { text: secret } }),
  ].join('\n') + '\n'
  await writeFile(session, open)
  await establishKeys(data, PASSPHRASE)
  const sent = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    connection: fakeConnection(),
  }
  const runtime = createRuntime(ctx, { snapshotOnStart: false, snapshotOnDispose: false, intervalHours: 6 }, {
    dataDir: data,
    dshHome: dsh,
    agentsHome: agents,
    env: {},
    intervalMs: 10 ** 9,
    sendResume: async (item) => sent.push(item),
  })
  await runtime.boot()
  const unmount = mount(ctx.connection, runtime)
  const token = (await readFile(join(data, 'route-token'), 'utf8')).trim()
  const local = (url, init = {}) => new Request(url, {
    ...init,
    headers: { origin: 'http://127.0.0.1', [TOKEN_HEADER]: token, ...(init.headers || {}) },
  })
  const update = await ctx.connection.routes.find((route) => route.path === '/api/undohaven/guard/update').fetch(local('http://127.0.0.1/api/undohaven/guard/update', {
    method: 'POST',
    body: JSON.stringify({ waitMs: 0 }),
  }))
  const body = await update.json()
  assert.equal(update.status, 200)
  assert.equal(body.idle, false)
  assert.equal(body.turns.length, 1)
  assert.equal(body.turns[0].sessionId, 'sess-live')
  await writeFile(session, [
    JSON.stringify({ version: 4, id: 'sess-live', createdAt: 1, delegationDepth: 0 }),
    JSON.stringify({ seq: 0, type: 'turn/start', data: { turn: 1 } }),
    JSON.stringify({ seq: 1, type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } }),
  ].join('\n') + '\n')
  await runtime.boot()
  assert.equal(sent.length, 1)
  assert.match(sent[0].prompt, /still running/)
  assert.equal(JSON.stringify(sent).includes(secret), false)
  const status = await ctx.connection.routes.find((route) => route.path === '/api/undohaven/status').fetch(local('http://127.0.0.1/api/undohaven/status'))
  const statusBody = await status.json()
  assert.match(statusBody.guardResume.prompts[0].prompt, /still running/)
  assert.equal(JSON.stringify(statusBody).includes(secret), false)
  unmount()
  await runtime.shutdown()
  await rm(root, { recursive: true, force: true })
})
