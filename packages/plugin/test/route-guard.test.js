import assert from 'node:assert/strict'
import test from 'node:test'
import { authorize, tokenBootstrapAllowed, TOKEN_HEADER } from '../route-guard.js'

const TOKEN_URL = 'http://127.0.0.1:8787/api/undohaven/token'

function ask(url, headers = {}) {
  return tokenBootstrapAllowed(new Request(url, { headers }))
}

test('token bootstrap allows a same-origin browser GET that omits Origin', () => {
  assert.equal(ask(TOKEN_URL, { 'sec-fetch-site': 'same-origin' }), true)
  assert.equal(ask(TOKEN_URL, { referer: 'http://127.0.0.1:8787/settings' }), true)
  assert.equal(ask(TOKEN_URL, {
    'sec-fetch-site': 'same-origin',
    referer: 'http://127.0.0.1:8787/settings',
  }), true)
  assert.equal(ask('http://localhost:8787/api/undohaven/token', {
    'sec-fetch-site': 'same-origin',
    referer: 'http://localhost:8787/',
  }), true)
  assert.equal(ask('http://[::1]:8787/api/undohaven/token', {
    'sec-fetch-site': 'Same-Origin',
    referer: 'http://[::1]:8787/settings',
  }), true)
})

test('token bootstrap still allows a matching loopback Origin', () => {
  assert.equal(ask(TOKEN_URL, { origin: 'http://127.0.0.1:8787' }), true)
  assert.equal(ask(TOKEN_URL, {
    origin: 'http://127.0.0.1:8787',
    'sec-fetch-site': 'same-origin',
    referer: 'http://127.0.0.1:8787/settings',
  }), true)
})

test('token bootstrap rejects a cross-site Origin', () => {
  assert.equal(ask(TOKEN_URL, { origin: 'https://evil.example' }), false)
  assert.equal(ask(TOKEN_URL, {
    origin: 'https://evil.example',
    'sec-fetch-site': 'cross-site',
  }), false)
  assert.equal(ask(TOKEN_URL, { origin: 'http://localhost:8787' }), false)
  assert.equal(ask(TOKEN_URL, { origin: 'http://127.0.0.1:9' }), false)
  assert.equal(ask(TOKEN_URL, { origin: 'null' }), false)
  assert.equal(ask('http://evil.example/api/undohaven/token', {
    origin: 'http://evil.example',
    'sec-fetch-site': 'same-origin',
    referer: 'http://evil.example/',
  }), false)
})

test('token bootstrap rejects Sec-Fetch-Site other than same-origin', () => {
  for (const site of ['cross-site', 'same-site', 'none']) {
    assert.equal(ask(TOKEN_URL, { 'sec-fetch-site': site }), false, site)
    assert.equal(ask(TOKEN_URL, {
      'sec-fetch-site': site,
      origin: 'http://127.0.0.1:8787',
      referer: 'http://127.0.0.1:8787/settings',
    }), false, site)
  }
})

test('token bootstrap rejects a cross-origin Referer', () => {
  assert.equal(ask(TOKEN_URL, { referer: 'https://evil.example/phish' }), false)
  assert.equal(ask(TOKEN_URL, {
    'sec-fetch-site': 'same-origin',
    referer: 'https://evil.example/phish',
  }), false)
  assert.equal(ask(TOKEN_URL, {
    origin: 'http://127.0.0.1:8787',
    referer: 'http://localhost:8787/settings',
  }), false)
  assert.equal(ask(TOKEN_URL, { referer: 'not a url' }), false)
})

test('token bootstrap rejects a bare request', () => {
  assert.equal(ask(TOKEN_URL), false)
  assert.equal(tokenBootstrapAllowed(new Request(TOKEN_URL)), false)
})

test('a same-origin status GET without Origin still authorizes with the route token', () => {
  const request = new Request('http://127.0.0.1:8787/api/undohaven/status', {
    headers: {
      'sec-fetch-site': 'same-origin',
      referer: 'http://127.0.0.1:8787/settings',
      [TOKEN_HEADER]: 'tok',
    },
  })
  assert.deepEqual(authorize(request, 'tok'), { ok: true })
})
