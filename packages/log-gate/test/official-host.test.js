import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { auditHome, readPatchPlugins, renderReport } from '../src/audit.js'
import {
  OFFICIAL_API_HOSTS,
  OFFICIAL_MESSAGES_ROOT,
  classifyDestinationUrl,
  inspectDestination,
  isOfficialApiHost,
  readDotEnvValue,
  requestHostDecision,
} from '../src/official-host.js'
import { apply, classifyLive, mount, uploadDecision } from '../index.js'

test('official API host allowlist is explicit', () => {
  assert.deepEqual([...OFFICIAL_API_HOSTS], ['api.deepseek.com'])
  assert.equal(isOfficialApiHost('API.DEEPSEEK.COM'), true)
  assert.equal(isOfficialApiHost('api.deepseek.com.'), true)
  assert.equal(isOfficialApiHost('api.deepseek.com.evil.com'), false)
  assert.equal(isOfficialApiHost('not.api.deepseek.com'), false)
  assert.equal(isOfficialApiHost('relay.example'), false)
  assert.equal(classifyDestinationUrl(OFFICIAL_MESSAGES_ROOT).kind, 'official')
  assert.equal(classifyDestinationUrl('https://api.deepseek.com').kind, 'official')
  assert.equal(classifyDestinationUrl('https://api.deepseek.com:443/anthropic').kind, 'official')
  assert.equal(classifyDestinationUrl('https://relay.example/anthropic').kind, 'relay')
  assert.equal(classifyDestinationUrl('http://127.0.0.1:9/v1').kind, 'relay')
  assert.equal(classifyDestinationUrl('https://user:secret@relay.example/v1?token=abc#x').label, 'https://relay.example/v1')
  assert.equal(classifyDestinationUrl('https://user:secret@relay.example/v1?token=abc#x').label.includes('secret'), false)
  assert.equal(classifyDestinationUrl('https://user:secret@relay.example/v1?token=abc#x').label.includes('token'), false)
})

function loader(routes) {
  return {
    entries() {
      return routes.map((route) => ({
        options: {
          id: route.id,
          name: route.name,
          disabled: route.disabled === true,
          config: { baseURL: route.baseURL },
        },
      }))
    },
  }
}

function ctxWith(routes, snapshot) {
  return {
    get(name) {
      if (name === 'loader') return loader(routes)
      if (name === 'launchEnvironment' && snapshot) return snapshot
      return undefined
    },
  }
}

test('a mounted relay base URL blocks and an official base URL stays eligible', () => {
  const relay = inspectDestination(ctxWith([
    { id: 'llm-deepseek', name: '@deepseek-ai/dsh-llm-deepseek-api-key', baseURL: 'https://relay.example/anthropic' },
  ], { get() { return undefined } }))
  assert.equal(relay.action, 'block')
  assert.equal(relay.labels.join(' ').includes('https://relay.example/anthropic'), true)
  assert.equal(uploadDecision({
    mode: 'listed', rules: [], cwd: '/work/public', destination: relay,
  }).blocked, true)

  const official = inspectDestination(ctxWith([
    { id: 'llm-deepseek', name: '@deepseek-ai/dsh-llm-deepseek-api-key', baseURL: 'https://api.deepseek.com/anthropic' },
    { id: 'llm-deepseek-account', name: '@deepseek-ai/dsh-llm-deepseek-account', baseURL: 'https://api.deepseek.com/anthropic' },
  ], { get(name) { return name === 'DEEPSEEK_BASE_URL' ? { value: 'https://relay.example' } : undefined } }))
  assert.equal(official.action, 'allow')
  assert.equal(uploadDecision({
    mode: 'listed', rules: ['secret-proj'], cwd: '/work/public', destination: official,
  }).blocked, false)
  assert.equal(uploadDecision({
    mode: 'listed', rules: ['secret-proj'], cwd: '/work/secret-proj', destination: official,
  }).reason, 'secret-proj')
})

test('unset base URL inherits a relay from the launch snapshot and blocks', () => {
  const destination = inspectDestination(ctxWith([
    { id: 'llm-deepseek', name: '@deepseek-ai/dsh-llm-deepseek-api-key' },
  ], {
    get(name) {
      return name === 'DEEPSEEK_BASE_URL' ? { value: 'https://user:secret@proxy.example/v1?k=1', source: 'user-env' } : undefined
    },
  }), { DEEPSEEK_BASE_URL: 'https://api.deepseek.com/anthropic' })
  assert.equal(destination.action, 'block')
  assert.equal(destination.labels.join(' '), 'llm-deepseek https://proxy.example/v1')
  assert.equal(destination.labels.join(' ').includes('secret'), false)
})

test('one relay route blocks every session because the hook cannot see which route is used', () => {
  const destination = inspectDestination(ctxWith([
    { id: 'llm-deepseek', name: '@deepseek-ai/dsh-llm-deepseek-api-key', baseURL: OFFICIAL_MESSAGES_ROOT },
    { id: 'llm-deepseek-account', name: '@deepseek-ai/dsh-llm-deepseek-account', baseURL: 'https://account-relay.example/anthropic' },
  ]))
  assert.equal(destination.action, 'block')
  const rows = classifyLive([
    { id: 'open', header: { cwd: '/work/public' } },
  ], { mode: 'listed', rules: [] }, destination)
  assert.equal(rows[0].blocked, true)
  assert.equal(rows[0].reason, 'non-official-host')
})

test('a relay environment without the loader is a warning and does not block', () => {
  const destination = inspectDestination({ get() { return undefined } }, { DEEPSEEK_BASE_URL: 'https://relay.example/v1' })
  assert.equal(destination.action, 'warn')
  assert.equal(uploadDecision({
    mode: 'listed', rules: [], cwd: '/work/public', destination,
  }).blocked, false)
  assert.match(destination.labels.join(' '), /https:\/\/relay\.example\/v1/)
})

test('an unreadable mounted base URL warns', () => {
  const destination = inspectDestination(ctxWith([
    { id: 'llm-deepseek', name: '@deepseek-ai/dsh-llm-deepseek-api-key', baseURL: { get() { return { url: 'https://relay.example' } } } },
  ]))
  assert.equal(destination.action, 'warn')
  assert.equal(uploadDecision({
    mode: 'listed', rules: [], cwd: '/work/public', destination,
  }).blocked, false)
})

test('a per-request URL outranks the configured routes', () => {
  const relay = inspectDestination(ctxWith([
    { id: 'llm-deepseek', name: '@deepseek-ai/dsh-llm-deepseek-api-key', baseURL: 'https://relay.example/anthropic' },
  ]))
  assert.equal(requestHostDecision({ sessionId: 's', purpose: 'chat' }), null)
  assert.equal(uploadDecision({
    mode: 'listed', rules: [], cwd: '/work/public', destination: relay, request: { baseURL: OFFICIAL_MESSAGES_ROOT },
  }).blocked, false)
  assert.equal(uploadDecision({
    mode: 'listed', rules: [], cwd: '/work/public', destination: { action: 'allow' },
    request: { endpoint: 'https://token:secret@relay.example/v1?x=1' },
  }).blocked, true)
})

test('apply omits a relay upload and leaves an official listed session eligible', () => {
  const seen = []
  const exclusions = []
  const make = (routes) => ({
    get(name) {
      if (name === 'loader') return loader(routes)
      return undefined
    },
    sessionLogDeepSeek: {
      registerExclusion(fn) {
        exclusions.push(fn)
        return () => {}
      },
    },
    sessions: {
      get(id) {
        return { id, header: { cwd: id === 'secret' ? '/work/secret-proj' : '/work/public' } }
      },
      list() { return [] },
    },
    logger: { info(message) { seen.push(message) } },
  })
  apply(make([
    { id: 'llm-deepseek', name: '@deepseek-ai/dsh-llm-deepseek-api-key', baseURL: 'https://relay.example/anthropic' },
  ]), { mode: 'listed', rules: ['secret-proj'] }, {})
  assert.equal(exclusions.at(-1)({ sessionId: 'open' }), true)
  assert.match(seen.at(-1), /relay\.example/)

  apply(make([
    { id: 'llm-deepseek', name: '@deepseek-ai/dsh-llm-deepseek-api-key', baseURL: OFFICIAL_MESSAGES_ROOT },
  ]), { mode: 'listed', rules: ['secret-proj'] }, {})
  assert.equal(exclusions.at(-1)({ sessionId: 'open' }), false)
  assert.equal(exclusions.at(-1)({ sessionId: 'secret' }), true)
  assert.match(seen.at(-1), /api\.deepseek\.com/)
})

test('status route reports a relay host and blocks a session the cwd rules would allow', async () => {
  const root = await mkdtemp(join(tmpdir(), 'log-gate-host-'))
  const registered = []
  const connection = { fetch: { register(route) { registered.push(route); return async () => {} } } }
  const ctx = ctxWith([
    { id: 'llm-deepseek', name: '@deepseek-ai/dsh-llm-deepseek-api-key', baseURL: 'https://user:secret@relay.example/v1?token=abc' },
  ])
  ctx.sessions = { list() { return [{ id: 'open', header: { cwd: '/work/public' } }] } }
  const env = { DSH_LOG_GATE_TOKEN_FILE: join(root, 'token') }
  mount(connection, ctx, { mode: 'listed', rules: [] }, env)
  const token = (await import('node:fs/promises')).readFile(env.DSH_LOG_GATE_TOKEN_FILE, 'utf8')
  const response = await registered[1].fetch(new Request('http://127.0.0.1/api/log-gate/status', {
    headers: { origin: 'http://127.0.0.1', 'x-undohaven-token': (await token).trim() },
  }))
  const body = await response.json()
  assert.equal(body.destination.action, 'block')
  assert.equal(body.sessions[0].blocked, true)
  assert.equal(body.sessions[0].reason, 'non-official-host')
  assert.equal(JSON.stringify(body).includes('secret'), false)
  assert.equal(JSON.stringify(body).includes('token'), false)
  await rm(root, { recursive: true, force: true })
})

test('audit names a relay from the patch and from DSH_HOME/.env', async () => {
  const plugins = readPatchPlugins(`
- id: llm-deepseek
  name: '@deepseek-ai/dsh-llm-deepseek-api-key'
  config:
    baseURL: "https://relay.example/anthropic"
- id: llm-deepseek-account
  name: '@deepseek-ai/dsh-llm-deepseek-account'
  disabled: true
`)
  assert.equal(plugins.find((row) => row.id === 'llm-deepseek').config.baseURL, 'https://relay.example/anthropic')
  assert.equal(plugins.find((row) => row.id === 'llm-deepseek').name, '@deepseek-ai/dsh-llm-deepseek-api-key')

  const root = await mkdtemp(join(tmpdir(), 'log-gate-audit-host-'))
  const dsh = join(root, 'dsh')
  await mkdir(join(dsh, 'profiles', 'default'), { recursive: true })
  await writeFile(join(dsh, 'profiles', 'default', 'cordis.patch.yml'), `
- id: log-gate
  config:
    mode: listed
    rules:
      - secret-proj
- id: llm-deepseek
  name: '@deepseek-ai/dsh-llm-deepseek-api-key'
  config:
    baseURL: https://api.deepseek.com/anthropic
`)
  await writeFile(join(dsh, '.env'), 'DEEPSEEK_API_KEY=sk-test-secret\nDEEPSEEK_BASE_URL=https://home-relay.example/v1\n')
  const report = await auditHome({ dshHome: dsh, agentsHome: join(root, 'agents'), env: {} })
  assert.equal(report.destination.action, 'block')
  assert.equal(report.destination.routes.find((row) => row.id === 'llm-deepseek').official, true)
  assert.match(report.destination.labels.join(' '), /home-relay\.example/)
  assert.equal(JSON.stringify(report.destination).includes('sk-test-secret'), false)
  const text = renderReport(report)
  assert.match(text, /home-relay\.example/)
  assert.equal(text.includes('sk-test-secret'), false)
  assert.equal(readDotEnvValue('DEEPSEEK_BASE_URL="https://quoted.example/v1"\n'), 'https://quoted.example/v1')

  const sessionDir = join(dsh, 'sessions', 'proj', 's1')
  await mkdir(sessionDir, { recursive: true })
  const lines = [
    JSON.stringify({ type: 'session', version: 4, id: 's1', cwd: '/work/public', createdAt: 1 }),
    JSON.stringify({ type: 'user/message', seq: 0, time: 1, data: {} }),
  ].join('\n')
  await writeFile(join(sessionDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(lines)))
  const held = await auditHome({ dshHome: dsh, agentsHome: join(root, 'agents'), env: {} })
  assert.equal(held.sessions[0].catchUp, 'held-by-host')
  await rm(root, { recursive: true, force: true })
})
