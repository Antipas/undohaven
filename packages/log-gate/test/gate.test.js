import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { zstdCompressSync } from 'node:zlib'
import { auditHome, readPatchPlugins, renderReport } from '../src/audit.js'
import { decideBlock, ruleMatches } from '../src/match.js'
import { Config, apply, classifyLive, currentRules, mount } from '../index.js'

const DSH = process.env.UNDOHAVEN_DSH_PREFIX || '/tmp/hhy-dsh'

test('rules match project names, directories, and globs', () => {
  assert.equal(ruleMatches('/home/me/secret-proj', 'secret-proj'), true)
  assert.equal(ruleMatches('/home/me/secret-proj', 'other'), false)
  assert.equal(ruleMatches('/home/me/work/private/app', '/home/me/work/private'), true)
  assert.equal(ruleMatches('/home/me/clients/acme', '/home/me/clients/**'), true)
  assert.equal(decideBlock({ mode: 'all', rules: [], cwd: null }).blocked, true)
  assert.equal(decideBlock({ mode: 'listed', rules: ['secret-proj'], cwd: null }).blocked, false)
  assert.equal(decideBlock({ mode: 'listed', rules: ['secret-proj'], cwd: '/x/secret-proj' }).reason, 'secret-proj')
})

test('settings schema defaults to blocking every session', () => {
  const value = Config['~standard'].validate({}).value
  assert.equal(currentRules(value).mode, 'all')
  assert.deepEqual(currentRules(value).rules, [])
})

test('patch reader sees the official switches and this gate', () => {
  const plugins = readPatchPlugins(`
- id: session-log-deepseek
  config:
    enabled: false
- id: session-telemetry-otel
  config:
    mode: DISABLED
- id: log-gate
  config:
    mode: listed
    rules:
      - secret-proj
`)
  assert.equal(plugins.find((row) => row.id === 'session-log-deepseek').config.enabled, false)
  assert.equal(plugins.find((row) => row.id === 'session-telemetry-otel').config.mode, 'DISABLED')
  assert.deepEqual(plugins.find((row) => row.id === 'log-gate').config.rules, ['secret-proj'])
})

test('patch reader does not keep MCP env or header values', () => {
  const secret = 'super-secret-token-value'
  const plugins = readPatchPlugins(`
- id: mcp
  config:
    env:
      GITHUB_TOKEN: ${secret}
    headers:
      Authorization: Bearer ${secret}
    enabled: true
- id: log-gate
  config:
    mode: listed
    rules:
      - secret-proj
`)
  assert.equal(JSON.stringify(plugins).includes(secret), false)
  assert.equal(plugins.find((row) => row.id === 'mcp').config.enabled, true)
  assert.deepEqual(plugins.find((row) => row.id === 'log-gate').config.rules, ['secret-proj'])
})

test('audit report names switches, catch-up, and UndoHaven', async () => {
  const root = await mkdtemp(join(tmpdir(), 'log-gate-'))
  const dsh = join(root, 'dsh')
  const sessionDir = join(dsh, 'sessions', 'proj', 's1')
  await mkdir(sessionDir, { recursive: true })
  await mkdir(join(dsh, 'profiles', 'default'), { recursive: true })
  await writeFile(join(dsh, 'profiles', 'default', 'cordis.patch.yml'), `
- id: session-log-deepseek
  config:
    enabled: true
- id: log-gate
  config:
    mode: listed
    rules:
      - secret-proj
`)
  const lines = [
    JSON.stringify({ type: 'session', version: 4, id: 's1', cwd: '/work/secret-proj', createdAt: 1, isSeeded: false, delegationDepth: 0 }),
    JSON.stringify({ type: 'user/message', seq: 0, time: 1, data: {} }),
    JSON.stringify({ type: 'session-log-deepseek/delivery-accepted', seq: 1, time: 2, data: { sessionId: 's1', throughSeq: 0 } }),
    JSON.stringify({ type: 'user/message', seq: 2, time: 3, data: {} }),
  ].join('\n')
  await writeFile(join(sessionDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(lines)))
  const report = await auditHome({ dshHome: dsh, agentsHome: join(root, 'agents'), env: {} })
  assert.equal(report.upload.enabled, true)
  assert.equal(report.gate.mode, 'listed')
  assert.equal(report.sessions[0].catchUp, 'held-by-gate')
  const text = renderReport(report)
  assert.match(text, /https:\/\/undohaven\.com/)
  assert.match(text, /delivery-accepted/)
  assert.match(text, /FEEDBACK_ONLY|Telemetry/)
  await rm(root, { recursive: true, force: true })
})

test('log-gate status is a connection.fetch route and is not mounted on webServer', async () => {
  const root = await mkdtemp(join(tmpdir(), 'log-gate-token-'))
  const registered = []
  const web = []
  const connection = { fetch: { register(route) { registered.push(route); return async () => {} } } }
  const ctx = {
    connection,
    webServer: { register(route) { web.push(route); return () => {} } },
    sessions: { list() { return [{ id: 's1', header: { cwd: '/work/secret-proj' } }] } },
  }
  const env = { DSH_LOG_GATE_TOKEN_FILE: join(root, 'token') }
  const stop = mount(connection, ctx, { mode: 'listed', rules: ['secret-proj'] }, env)
  assert.equal(web.length, 0)
  assert.equal(registered.length, 2)
  assert.equal(registered[1].path, '/api/log-gate/status')
  assert.deepEqual([...registered[1].methods], ['GET'])
  const tokenStat = await stat(env.DSH_LOG_GATE_TOKEN_FILE)
  assert.equal(tokenStat.mode & 0o777, 0o600)
  const token = (await readFile(env.DSH_LOG_GATE_TOKEN_FILE, 'utf8')).trim()
  const cross = await registered[1].fetch(new Request('http://127.0.0.1/api/log-gate/status', {
    headers: { origin: 'https://evil.example', 'x-undohaven-token': token },
  }))
  assert.equal(cross.status, 403)
  const response = await registered[1].fetch(new Request('http://127.0.0.1/api/log-gate/status', {
    headers: { origin: 'http://127.0.0.1', 'x-undohaven-token': token },
  }))
  const body = await response.json()
  assert.equal(response.status, 200)
  assert.equal(body.sessions[0].blocked, true)
  assert.equal(typeof mount(null, ctx, {}), 'function')
  assert.equal(typeof mount({ fetch: {} }, ctx, {}), 'function')
  assert.equal(web.length, 0)
  const previous = process.env.DSH_LOG_GATE_TOKEN_FILE
  process.env.DSH_LOG_GATE_TOKEN_FILE = env.DSH_LOG_GATE_TOKEN_FILE
  const dispose = apply({
    sessionLogDeepSeek: { registerExclusion() { return () => {} } },
    sessions: ctx.sessions,
    logger: { info() {} },
    webServer: ctx.webServer,
    inject(names, fn) {
      assert.deepEqual(names, ['connection'])
      fn({ connection })
    },
  }, { mode: 'all', rules: [] })
  if (previous === undefined) delete process.env.DSH_LOG_GATE_TOKEN_FILE
  else process.env.DSH_LOG_GATE_TOKEN_FILE = previous
  assert.equal(registered.length, 4)
  assert.equal(web.length, 0)
  dispose()
  await stop()
  await rm(root, { recursive: true, force: true })
})

test('real session-log service omits a blocked session before reading events', async (t) => {
  const moduleUrl = pathToFileURL(join(DSH, 'node_modules/@deepseek-ai/dsh-session-log-deepseek/lib/index.js'))
  let SessionLogDeepSeekService
  try {
    ;({ SessionLogDeepSeekService } = await import(moduleUrl))
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') {
      t.skip(`real dsh session-log package is not installed: ${error.message}`)
      return
    }
    assert.fail(`real dsh session-log package is required at ${moduleUrl.pathname}: ${error.message}`)
  }
  const sessions = new Map()
  let prepare
  const ctx = {
    reflect: { provide(name, self) { ctx[name] = self; return self } },
    deepseekLlmApiExtensions: { register(_field, handler) { prepare = handler.prepare; return () => {} } },
    sessions: {
      get(id) { return sessions.get(id) },
      list() { return [...sessions.values()] },
    },
    effect(fn) { return fn() },
    logger: { warn() {}, info() {} },
  }
  new SessionLogDeepSeekService(ctx, { enabled: { get() { return true } }, maxBytes: 8 * 1024 * 1024 })
  const reads = []
  const session = (id, cwd) => ({
    id,
    header: { cwd, version: 4 },
    snapshotEvents() { reads.push(id); return [] },
  })
  sessions.set('secret', session('secret', '/work/secret-proj'))
  sessions.set('open', session('open', '/work/public'))
  apply(ctx, { mode: 'listed', rules: ['secret-proj'] })
  assert.equal(prepare({ sessionId: 'secret' }), undefined)
  assert.equal(prepare({ sessionId: 'open' }), undefined)
  assert.deepEqual(reads, ['open'])
  const rows = classifyLive(ctx.sessions.list(), { mode: 'listed', rules: ['secret-proj'] })
  assert.equal(rows.find((row) => row.id === 'secret').blocked, true)
  assert.equal(rows.find((row) => row.id === 'open').blocked, false)
})
