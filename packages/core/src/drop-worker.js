import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { dropPageHtml } from './drop-browser.js'
import {
  DROP_ID,
  DROP_LIMITS,
  assertDropCiphertext,
  clientIpHash,
  dropObjectKey,
  normalizeExpiryHours,
} from './drop.js'
import { HouhuiError } from './errors.js'

/**
 * Anonymous ciphertext drops.
 * Mount this on the existing Worker. Do not deploy a second worker from this repo.
 * R2 bucket: undohaven-chunks. Suggested binding: CHUNKS.
 * D1: apply migrations/drops.sql by hand. AUTO_MIGRATE is off.
 * The key is never read here. It stays in the URL fragment.
 */
export const DROP_MIGRATION_SQL = `CREATE TABLE IF NOT EXISTS drops (
  id TEXT PRIMARY KEY,
  bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  ip_hash TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_drops_expires ON drops (expires_at);
CREATE INDEX IF NOT EXISTS idx_drops_ip ON drops (ip_hash, expires_at);

CREATE TABLE IF NOT EXISTS drop_rates (
  ip_hash TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  hits INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  PRIMARY KEY (ip_hash, window_start)
);
`

export const DROP_SQL = Object.freeze({
  insertDrop: 'INSERT INTO drops (id, bytes, created_at, expires_at, ip_hash) VALUES (?, ?, ?, ?, ?)',
  getDrop: 'SELECT id, bytes, created_at, expires_at, ip_hash FROM drops WHERE id = ?',
  deleteDrop: 'DELETE FROM drops WHERE id = ?',
  expired: 'SELECT id FROM drops WHERE expires_at <= ? ORDER BY expires_at ASC LIMIT ?',
  liveBytes: 'SELECT COALESCE(SUM(bytes), 0) AS live FROM drops WHERE ip_hash = ? AND expires_at > ?',
  getRate: 'SELECT hits, bytes FROM drop_rates WHERE ip_hash = ? AND window_start = ?',
  insertRate: 'INSERT INTO drop_rates (ip_hash, window_start, hits, bytes) VALUES (?, ?, ?, ?)',
  updateRate: 'UPDATE drop_rates SET hits = ?, bytes = ? WHERE ip_hash = ? AND window_start = ?',
})

const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-robots-tag': 'noindex, nofollow',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'",
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    },
  })
}

function fail(status, code, zh, en) {
  return json(status, { error: code, zh, en })
}

function limitsOf(ctx) {
  return { ...DROP_LIMITS, ...(ctx.limits || {}) }
}

function nowOf(ctx) {
  return typeof ctx.now === 'function' ? Number(ctx.now()) : Date.now()
}

export function createMemoryDropStore() {
  const objects = new Map()
  const drops = new Map()
  const rates = new Map()
  return {
    async putObject(key, bytes) {
      objects.set(key, Buffer.from(bytes))
    },
    async getObject(key) {
      const value = objects.get(key)
      return value ? Buffer.from(value) : null
    },
    async deleteObject(key) {
      objects.delete(key)
    },
    async insertDrop(row) {
      drops.set(row.id, { ...row })
    },
    async getDrop(id) {
      const row = drops.get(id)
      return row ? { ...row } : null
    },
    async deleteDrop(id) {
      drops.delete(id)
    },
    async expiredIds(now, limit) {
      return [...drops.values()]
        .filter((row) => row.expires_at <= now)
        .sort((a, b) => a.expires_at - b.expires_at)
        .slice(0, limit)
        .map((row) => row.id)
    },
    async liveBytes(ipHash, now) {
      let total = 0
      for (const row of drops.values()) {
        if (row.ip_hash === ipHash && row.expires_at > now) total += row.bytes
      }
      return total
    },
    async addRate(ipHash, windowStart, bytes) {
      const key = `${ipHash}:${windowStart}`
      const current = rates.get(key) || { hits: 0, bytes: 0 }
      current.hits += 1
      current.bytes += bytes
      rates.set(key, current)
      return { hits: current.hits, bytes: current.bytes }
    },
  }
}

export function createD1DropStore(db, bucket) {
  const one = async (sql, args) => db.prepare(sql).bind(...args).first()
  const run = async (sql, args) => db.prepare(sql).bind(...args).run()
  return {
    async putObject(key, bytes) {
      await bucket.put(key, bytes)
    },
    async getObject(key) {
      const obj = await bucket.get(key)
      if (!obj) return null
      return Buffer.from(await obj.arrayBuffer())
    },
    async deleteObject(key) {
      await bucket.delete(key)
    },
    async insertDrop(row) {
      await run(DROP_SQL.insertDrop, [row.id, row.bytes, row.created_at, row.expires_at, row.ip_hash])
    },
    async getDrop(id) {
      return one(DROP_SQL.getDrop, [id])
    },
    async deleteDrop(id) {
      await run(DROP_SQL.deleteDrop, [id])
    },
    async expiredIds(now, limit) {
      const result = await db.prepare(DROP_SQL.expired).bind(now, limit).all()
      return (result.results || []).map((row) => row.id)
    },
    async liveBytes(ipHash, now) {
      const row = await one(DROP_SQL.liveBytes, [ipHash, now])
      return Number(row?.live || 0)
    },
    async addRate(ipHash, windowStart, bytes) {
      const current = await one(DROP_SQL.getRate, [ipHash, windowStart])
      const hits = Number(current?.hits || 0) + 1
      const total = Number(current?.bytes || 0) + bytes
      if (!current) await run(DROP_SQL.insertRate, [ipHash, windowStart, hits, total])
      else await run(DROP_SQL.updateRate, [hits, total, ipHash, windowStart])
      return { hits, bytes: total }
    },
  }
}

async function deleteStored(store, id) {
  await store.deleteObject(dropObjectKey(id)).catch(() => {})
  await store.deleteDrop(id).catch(() => {})
}

export async function sweepExpired(store, now, limit = DROP_LIMITS.sweepLimit) {
  const ids = await store.expiredIds(now, limit)
  for (const id of ids) await deleteStored(store, id)
  return ids.length
}

function page() {
  return new Response(dropPageHtml(), { status: 200, headers: PAGE_HEADERS })
}

function gone() {
  return fail(404, 'drop_missing', '已经过期或从未存在。过期后会删除，找不回来。', 'This drop expired or never existed. It cannot be recovered.')
}

async function loadLive(store, id, now) {
  const row = await store.getDrop(id)
  if (!row || Number(row.expires_at) <= now) {
    await deleteStored(store, id)
    return null
  }
  return row
}

export async function handleDropRequest(request, ctx = {}) {
  const url = new URL(request.url)
  const path = url.pathname.replace(/\/+$/, '') || '/'
  const limits = limitsOf(ctx)
  const now = nowOf(ctx)
  const store = ctx.store
  const publicBase = String(ctx.publicBase || url.origin).replace(/\/$/, '')

  if (path === '/v1/drops/sweep' && request.method === 'POST') {
    const deleted = await sweepExpired(store, now, limits.sweepLimit)
    return json(200, { deleted })
  }

  const bytesMatch = path.match(/^\/v1\/drops\/(drop_[0-9a-f]{32})(\/meta)?$/)
  const pageMatch = path.match(/^\/d\/(drop_[0-9a-f]{32})$/)
  if (!bytesMatch && !pageMatch && path !== '/v1/drops') return null

  if (pageMatch) {
    if (request.method !== 'GET') return fail(405, 'method', '只接受 GET', 'Only GET is accepted')
    return page()
  }

  if (path === '/v1/drops') {
    if (request.method !== 'POST') return fail(405, 'method', '只接受 POST', 'Only POST is accepted')
    let hours
    try {
      hours = normalizeExpiryHours(url.searchParams.get('expiryHours') ?? url.searchParams.get('hours') ?? undefined, limits)
    } catch (error) {
      if (error instanceof HouhuiError) return fail(400, error.code, error.zh, error.en)
      throw error
    }
    const declared = Number(request.headers.get('content-length') || 0)
    if (declared > limits.maxStoredBytes) {
      return fail(413, 'drop_too_large', `密文超过 ${limits.maxStoredBytes} 字节`, `Ciphertext exceeds ${limits.maxStoredBytes} bytes`)
    }
    const body = Buffer.from(await request.arrayBuffer())
    if (body.length > limits.maxStoredBytes) {
      return fail(413, 'drop_too_large', `密文超过 ${limits.maxStoredBytes} 字节`, `Ciphertext exceeds ${limits.maxStoredBytes} bytes`)
    }
    await sweepExpired(store, now, limits.sweepLimit)
    const ipHash = clientIpHash(request, ctx.ipSalt)
    const windowStart = now - (now % limits.windowMs)
    const rate = await store.addRate(ipHash, windowStart, body.length)
    if (rate.hits > limits.uploadsPerHour || rate.bytes > limits.bytesPerHour) {
      return fail(429, 'drop_rate', '这个网络的投递太多了。请过一小时再试。', 'Too many drops from this network. Try again in an hour.')
    }
    try {
      assertDropCiphertext(body, limits)
    } catch (error) {
      if (error instanceof HouhuiError) return fail(400, error.code, error.zh, error.en)
      throw error
    }
    const live = await store.liveBytes(ipHash, now)
    if (live + body.length > limits.liveBytesPerIp) {
      return fail(429, 'drop_rate', '这个网络上还没过期的投递已经满了。', 'Live drops from this network are at the cap.')
    }
    const id = `drop_${randomBytes(16).toString('hex')}`
    if (!DROP_ID.test(id)) throw new Error('id')
    const key = dropObjectKey(id)
    await store.putObject(key, body)
    try {
      await store.insertDrop({
        id,
        bytes: body.length,
        created_at: now,
        expires_at: now + hours * 60 * 60 * 1000,
        ip_hash: ipHash,
      })
    } catch (error) {
      await store.deleteObject(key).catch(() => {})
      throw error
    }
    return json(201, {
      id,
      expiresAt: new Date(now + hours * 60 * 60 * 1000).toISOString(),
      expiryHours: hours,
      bytes: body.length,
      url: `${publicBase}/d/${id}`,
    })
  }

  const id = bytesMatch[1]
  const meta = Boolean(bytesMatch[2])
  if (request.method !== 'GET') return fail(405, 'method', '只接受 GET', 'Only GET is accepted')
  const row = await loadLive(store, id, now)
  if (!row) return gone()
  if (meta) {
    return json(200, {
      id,
      expiresAt: new Date(Number(row.expires_at)).toISOString(),
      bytes: Number(row.bytes),
    })
  }
  const obj = await store.getObject(dropObjectKey(id))
  if (!obj) {
    await store.deleteDrop(id).catch(() => {})
    return gone()
  }
  return new Response(obj, {
    status: 200,
    headers: {
      'content-type': 'application/octet-stream',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'content-length': String(obj.length),
    },
  })
}

const SKIP_HEADERS = new Set(['host', 'connection', 'transfer-encoding', 'keep-alive', 'content-length'])

function headerPairs(headers) {
  const out = new Headers()
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || SKIP_HEADERS.has(name.toLowerCase())) continue
    if (Array.isArray(value)) {
      for (const item of value) out.append(name, item)
    } else out.set(name, value)
  }
  return out
}

export function listenDropServer(opts = {}) {
  const store = opts.store || createMemoryDropStore()
  const server = createServer(async (req, res) => {
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = Buffer.concat(chunks)
      const host = req.headers.host || '127.0.0.1'
      const request = new Request(`http://${host}${req.url}`, {
        method: req.method,
        headers: headerPairs(req.headers),
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
      })
      const address = server.address()
      const publicBase = opts.publicBase || (address && typeof address === 'object' ? `http://127.0.0.1:${address.port}` : `http://${host}`)
      const response = await handleDropRequest(request, {
        store,
        publicBase,
        now: opts.now,
        limits: opts.limits,
        ipSalt: opts.ipSalt || 'test-salt',
      })
      const finalResponse = response || new Response('not found', { status: 404 })
      const out = Buffer.from(await finalResponse.arrayBuffer())
      const headers = {}
      finalResponse.headers.forEach((value, key) => {
        headers[key] = value
      })
      res.writeHead(finalResponse.status, headers)
      res.end(out)
    } catch (error) {
      res.writeHead(500, { 'content-type': 'text/plain' })
      res.end(error?.stack || String(error))
    }
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.port || 0, '127.0.0.1', () => {
      const address = server.address()
      const url = `http://127.0.0.1:${address.port}`
      resolve({
        server,
        store,
        url,
        close: () => new Promise((done) => server.close(() => done())),
      })
    })
  })
}
