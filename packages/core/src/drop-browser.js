/** Browser decrypt. The same string is what the drop page runs. No Node APIs. */
export const BROWSER_RUNTIME = `
function fromB64url(text) {
  const clean = String(text || '').trim()
  if (!/^[A-Za-z0-9_-]+$/.test(clean)) throw new Error('bad key')
  const pad = clean.length % 4 === 0 ? '' : '='.repeat(4 - (clean.length % 4))
  const b64 = clean.replace(/-/g, '+').replace(/_/g, '/') + pad
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i)
  return out
}
function copyBytes(bytes) {
  const out = new Uint8Array(bytes.byteLength)
  out.set(bytes)
  return out
}
async function undoHavenOpen(bytes, keyBytes) {
  const u8 = copyBytes(bytes)
  if (u8.length < 8 || u8[0] !== 85 || u8[1] !== 72 || u8[2] !== 86 || u8[3] !== 80) throw new Error('pad')
  const len = new DataView(u8.buffer, u8.byteOffset, u8.byteLength).getUint32(4, false)
  if (len < 30 || 8 + len > u8.length) throw new Error('pad')
  const sealed = u8.slice(8, 8 + len)
  if (sealed[0] !== 1 || sealed[1] !== 0) throw new Error('seal')
  const iv = sealed.slice(2, 14)
  const data = sealed.slice(14)
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['decrypt'])
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, data))
  let nl = -1
  const cap = Math.min(plain.length, 1024)
  for (let i = 0; i < cap; i += 1) if (plain[i] === 10) { nl = i; break }
  if (nl < 1) throw new Error('envelope')
  const header = JSON.parse(new TextDecoder().decode(plain.subarray(0, nl)))
  if (!header || header.v !== 1) throw new Error('envelope')
  let name = String(header.name || 'drop.bin').replace(/\\\\/g, '/').split('/').pop() || 'drop.bin'
  name = name.replace(/[\\u0000-\\u001f]/g, '').slice(0, 180)
  if (!name || name === '.' || name === '..') name = 'drop.bin'
  return { name, file: plain.slice(nl + 1) }
}
`

export function dropPageHtml() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex, nofollow">
<title>UndoHaven drop</title>
<style>
  body { font: 16px/1.45 ui-sans-serif, system-ui, sans-serif; margin: 2rem auto; max-width: 36rem; color: #1c1917; }
  button { font: inherit; padding: 0.45rem 0.9rem; }
  .muted { color: #44403c; }
</style>
</head>
<body>
<p id="status">Opening this drop on this device. / 正在这台设备上打开。</p>
<button id="save" hidden type="button">Save file / 保存文件</button>
<p class="muted">Unofficial third-party. The key stays in the link fragment and is not sent to the server. After the link expires the ciphertext is deleted and cannot be recovered. / 非官方第三方。密钥只在链接片段里，不会发给服务器。过期后密文会删除，无法恢复。</p>
<script>
${BROWSER_RUNTIME}
;(async () => {
  const status = document.getElementById('status')
  const save = document.getElementById('save')
  const gone = '已经过期或从未存在。过期后会删除，找不回来。 / This drop expired or never existed. It cannot be recovered.'
  const id = (location.pathname.split('/').filter(Boolean).pop() || '')
  const keyText = new URLSearchParams(location.hash.startsWith('#') ? location.hash.slice(1) : '').get('k')
  if (!/^drop_[0-9a-f]{32}$/.test(id)) {
    status.textContent = '链接不完整。 / This link is not a drop.'
    return
  }
  if (!keyText) {
    status.textContent = '链接片段里没有密钥。服务器解不开这个文件。 / This link has no key in the fragment. The server cannot decrypt the file.'
    return
  }
  let keyBytes
  try { keyBytes = fromB64url(keyText) } catch { status.textContent = '密钥无法识别。 / The key encoding is not recognized.'; return }
  const meta = await fetch('/v1/drops/' + id + '/meta', { cache: 'no-store', referrerPolicy: 'no-referrer' })
  if (!meta.ok) { status.textContent = gone; return }
  const info = await meta.json()
  const body = await fetch('/v1/drops/' + id, { cache: 'no-store', referrerPolicy: 'no-referrer' })
  if (!body.ok) { status.textContent = gone; return }
  try {
    const opened = await undoHavenOpen(new Uint8Array(await body.arrayBuffer()), keyBytes)
    status.textContent = opened.name + ' (' + opened.file.length + ' bytes). Expires ' + info.expiresAt + '.'
    save.hidden = false
    save.onclick = () => {
      const a = document.createElement('a')
      a.href = URL.createObjectURL(new Blob([opened.file]))
      a.download = opened.name
      a.rel = 'noopener'
      a.click()
    }
  } catch {
    status.textContent = '密钥对不上。 / The key does not open this drop.'
  }
})()
</script>
</body>
</html>`
}
