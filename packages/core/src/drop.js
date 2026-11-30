import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { isPadded, padBlob, unpadBlob } from './byo.js'
import { open, seal } from './crypto.js'
import { HouhuiError } from './errors.js'

/** Anonymous drop limits. Not a price and not a plan. */
export const DROP_LIMITS = Object.freeze({
  maxStoredBytes: 100 * 1024 * 1024,
  padBytes: 64 * 1024,
  overheadBudget: 4096,
  expiryHours: Object.freeze([1, 6, 24, 48]),
  defaultExpiryHours: 1,
  uploadsPerHour: 8,
  bytesPerHour: 100 * 1024 * 1024,
  liveBytesPerIp: 200 * 1024 * 1024,
  windowMs: 60 * 60 * 1000,
  sweepLimit: 32,
})

export const DROP_ID = /^drop_[0-9a-f]{32}$/

export const DROP_HINT = Object.freeze({
  zh: '专业版可以把这份文件和本机配置带到别的机器上，并保留得比这条链接更久。https://undohaven.com/zh/pricing?utm_source=drop',
  en: 'Pro backup keeps the file and your profile across machines, for longer than this link. https://undohaven.com/pricing?utm_source=drop',
})

export function maxPlaintextBytes(limits = DROP_LIMITS) {
  return limits.maxStoredBytes - limits.padBytes - limits.overheadBudget
}

export function dropObjectKey(id) {
  if (!DROP_ID.test(id)) throw new Error('bad drop id')
  return `drops/${id}`
}

export function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

export function fromB64url(text) {
  const clean = String(text || '').trim()
  if (!/^[A-Za-z0-9_-]+$/.test(clean)) {
    throw new HouhuiError('bad_key', '密钥编码无法识别', 'The key encoding is not recognized')
  }
  const pad = clean.length % 4 === 0 ? '' : '='.repeat(4 - (clean.length % 4))
  return Buffer.from(clean.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64')
}

export function sanitizeDropName(name) {
  const base = String(name || '').replace(/\\/g, '/').split('/').pop() || ''
  const clean = base.replace(/[\u0000-\u001f]/g, '').slice(0, 180)
  if (!clean || clean === '.' || clean === '..') return 'drop.bin'
  return clean
}

export function normalizeExpiryHours(value, limits = DROP_LIMITS) {
  if (value === undefined || value === null || value === '' || value === true) return limits.defaultExpiryHours
  const hours = Number(value)
  if (!limits.expiryHours.includes(hours)) {
    throw new HouhuiError(
      'bad_expiry',
      `保留时间只能是 ${limits.expiryHours.join('、')} 小时`,
      `Expiry must be ${limits.expiryHours.join(', ')} hours`,
    )
  }
  return hours
}

export function packDropPlaintext(bytes, name) {
  const body = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  const header = Buffer.from(`${JSON.stringify({ v: 1, name: sanitizeDropName(name) })}\n`, 'utf8')
  return Buffer.concat([header, body])
}

/** Seal a drop. Compression stays off so a browser can open the same bytes. */
export function sealDrop(key, bytes, name) {
  const packed = packDropPlaintext(bytes, name)
  if (packed.length > maxPlaintextBytes() + DROP_LIMITS.overheadBudget) {
    throw new HouhuiError(
      'drop_too_large',
      `文件超过 ${maxPlaintextBytes()} 字节`,
      `File exceeds ${maxPlaintextBytes()} bytes`,
    )
  }
  return seal(key, packed, { compress: false })
}

export function openDrop(key, sealed) {
  const plain = open(key, sealed)
  const nl = plain.indexOf(0x0a)
  if (nl < 1 || nl > 1024) {
    throw new HouhuiError('bad_drop', '密文不是一份 drop', 'Ciphertext is not a drop')
  }
  let header
  try {
    header = JSON.parse(plain.subarray(0, nl).toString('utf8'))
  } catch {
    throw new HouhuiError('bad_drop', '密文不是一份 drop', 'Ciphertext is not a drop')
  }
  if (!header || header.v !== 1) {
    throw new HouhuiError('bad_drop', '密文不是一份 drop', 'Ciphertext is not a drop')
  }
  return { name: sanitizeDropName(header.name), bytes: Buffer.from(plain.subarray(nl + 1)) }
}

export function assertDropCiphertext(buf, limits = DROP_LIMITS) {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
  if (bytes.length === 0 || bytes.length > limits.maxStoredBytes || bytes.length % limits.padBytes !== 0 || !isPadded(bytes)) {
    throw new HouhuiError(
      'drop_plaintext',
      '请求体必须是本机封好的密文，不能是原文',
      'The body must be ciphertext sealed on the client, not the original file',
    )
  }
  let inner
  try {
    inner = unpadBlob(bytes)
  } catch {
    throw new HouhuiError('drop_plaintext', '请求体必须是本机封好的密文，不能是原文', 'The body must be ciphertext sealed on the client, not the original file')
  }
  if (inner.length < 30 || inner[0] !== 1 || inner[1] !== 0) {
    throw new HouhuiError('drop_plaintext', '请求体必须是本机封好的密文，不能是原文', 'The body must be ciphertext sealed on the client, not the original file')
  }
  return bytes
}

export function parseDropLink(link) {
  const raw = String(link || '').trim()
  if (!raw) {
    throw new HouhuiError('need_link', '请提供带片段密钥的完整链接', 'Pass the full link, including the fragment key')
  }
  let url
  try {
    url = new URL(raw)
  } catch {
    throw new HouhuiError('bad_link', '链接无法解析', 'The link could not be parsed')
  }
  if (url.searchParams.has('k') || url.searchParams.has('key')) {
    throw new HouhuiError(
      'key_in_query',
      '密钥不能放在查询参数里，否则会发给服务器。请使用 #k= 片段。',
      'The key must be in the URL fragment (#k=), not the query, or it would be sent to the server.',
    )
  }
  const fragment = url.hash.startsWith('#') ? url.hash.slice(1) : ''
  const keyText = new URLSearchParams(fragment).get('k')
  if (!keyText) {
    throw new HouhuiError('need_key', '链接片段里没有密钥。服务器解不开这个文件。', 'The link fragment has no key. The server cannot decrypt this file.')
  }
  const key = fromB64url(keyText)
  if (key.length !== 32) {
    throw new HouhuiError('bad_key', '片段里的密钥长度不对', 'The fragment key has the wrong length')
  }
  const id = url.pathname.split('/').filter(Boolean).pop()
  if (!DROP_ID.test(id || '')) {
    throw new HouhuiError('bad_link', '链接里没有 drop 编号', 'The link has no drop id')
  }
  return { id, key, origin: url.origin }
}

export function dropApiBase(opts = {}, env = process.env) {
  const raw = opts.apiBase || env.UNDOHAVEN_API || env.UNDOHAVEN_DROP_API || 'https://undohaven.com'
  return String(raw).replace(/\/$/, '')
}

function hashIp(ip, salt) {
  return createHash('sha256').update(`undohaven-drop\n${salt}\n${ip}`).digest('hex')
}

export function clientIpHash(request, salt) {
  const ip = request.headers.get('cf-connecting-ip') || 'unknown'
  return hashIp(ip.trim() || 'unknown', salt || 'undohaven-drop-v1')
}

async function readDropSource(filePath, limits) {
  const abs = resolve(filePath)
  let info
  try {
    info = await lstat(abs)
  } catch (error) {
    if (error.code === 'ENOENT') throw new HouhuiError('not_found', '找不到这个文件', 'That file does not exist')
    throw error
  }
  if (info.isSymbolicLink()) throw new HouhuiError('symlink', '不跟随符号链接', 'Refusing to follow a symlink')
  if (!info.isFile()) throw new HouhuiError('not_file', '只能投递一个普通文件', 'Drop one regular file')
  const cap = maxPlaintextBytes(limits)
  if (info.size > cap) {
    throw new HouhuiError('drop_too_large', `文件超过 ${cap} 字节`, `File exceeds ${cap} bytes`)
  }
  return { bytes: await readFile(abs), name: basename(abs) }
}

async function throwResponse(response) {
  let parsed = null
  try {
    parsed = await response.json()
  } catch {
    parsed = null
  }
  throw new HouhuiError(
    parsed?.error || `http_${response.status}`,
    parsed?.zh || `投递失败（${response.status}）`,
    parsed?.en || `Drop failed (${response.status})`,
  )
}

export async function dropFile(filePath, opts = {}) {
  const limits = { ...DROP_LIMITS, ...(opts.limits || {}) }
  const hours = normalizeExpiryHours(opts.expiryHours ?? opts.hours, limits)
  const source = await readDropSource(filePath, limits)
  const key = opts.key ? Buffer.from(opts.key) : randomBytes(32)
  if (key.length !== 32) throw new HouhuiError('bad_key', '数据密钥长度不对', 'The data key has the wrong length')
  const sealed = sealDrop(key, source.bytes, source.name)
  const body = padBlob(sealed)
  assertDropCiphertext(body, limits)
  const apiBase = dropApiBase(opts, opts.env)
  const doFetch = opts.fetch || globalThis.fetch
  const endpoint = `${apiBase}/v1/drops?expiryHours=${hours}`
  let response
  try {
    response = await doFetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/octet-stream', ...(opts.headers || {}) },
      body,
    })
  } catch (error) {
    throw new HouhuiError('drop_offline', '投递服务器没有响应', `Drop server did not respond (${error.message})`)
  }
  if (!response.ok) await throwResponse(response)
  const payload = await response.json()
  if (typeof payload.url !== 'string' || payload.url.includes('#') || payload.url.includes('k=')) {
    throw new HouhuiError('bad_response', '服务器不该返回密钥', 'The server must not return the key')
  }
  const url = `${payload.url}#k=${b64url(key)}`
  return {
    id: payload.id,
    expiresAt: payload.expiresAt,
    expiryHours: payload.expiryHours || hours,
    bytes: source.bytes.length,
    storedBytes: body.length,
    url,
    hint: DROP_HINT,
  }
}

async function destPath(output, name, force) {
  const fileName = sanitizeDropName(name)
  let target = output ? resolve(output) : resolve(fileName)
  if (output) {
    try {
      const info = await lstat(target)
      if (info.isDirectory()) target = join(target, fileName)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  if (!force) {
    try {
      await lstat(target)
      throw new HouhuiError('exists', `已经有文件 ${target}`, `Refusing to overwrite ${target}`)
    } catch (error) {
      if (error instanceof HouhuiError) throw error
      if (error.code !== 'ENOENT') throw error
    }
  }
  await mkdir(dirname(target), { recursive: true })
  return target
}

export async function takeDrop(link, opts = {}) {
  const parsed = parseDropLink(link)
  const apiBase = (opts.apiBase || parsed.origin).replace(/\/$/, '')
  const endpoint = `${apiBase}/v1/drops/${parsed.id}`
  if (endpoint.includes('#') || endpoint.includes(b64url(parsed.key))) {
    throw new HouhuiError('key_leaked', '取回请求不能带密钥', 'The download request must not include the key')
  }
  const doFetch = opts.fetch || globalThis.fetch
  let response
  try {
    response = await doFetch(endpoint, { method: 'GET', redirect: 'error' })
  } catch (error) {
    throw new HouhuiError('drop_offline', '投递服务器没有响应', `Drop server did not respond (${error.message})`)
  }
  if (!response.ok) await throwResponse(response)
  const stored = Buffer.from(await response.arrayBuffer())
  const opened = openDrop(parsed.key, unpadBlob(stored))
  const path = await destPath(opts.output, opened.name, opts.force === true)
  await writeFile(path, opened.bytes, { mode: 0o600 })
  return { id: parsed.id, path, name: opened.name, bytes: opened.bytes.length }
}
