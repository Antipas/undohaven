/** Known public anonymous file hosts agents curl when they want a link. */
export const PUBLIC_TEMP_HOSTS = Object.freeze([
  'tempfile.org',
  'tmpfiles.org',
  '0x0.st',
  'catbox.moe',
  'litterbox.catbox.moe',
  'transfer.sh',
  'file.io',
  'uguu.se',
  'gofile.io',
  'pixeldrain.com',
  'bashupload.com',
  'oshi.at',
  'anonfiles.com',
  'filebin.net',
  'temp.sh',
  'x0.at',
])

const BOUND = '[\\s\'"=:@]'

function hostMatches(host) {
  const name = String(host || '').toLowerCase().replace(/\.$/, '')
  return PUBLIC_TEMP_HOSTS.some((item) => name === item || name.endsWith(`.${item}`))
}

export function publicHostsIn(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '')
  const found = new Set()
  const urls = text.match(/https?:\/\/[^\s'"<>]+/gi) || []
  for (const raw of urls) {
    const trimmed = raw.replace(/[),.;]+$/g, '')
    try {
      const host = new URL(trimmed).hostname
      if (hostMatches(host)) found.add(host.toLowerCase())
    } catch {
      /* skip */
    }
  }
  for (const item of PUBLIC_TEMP_HOSTS) {
    const re = new RegExp(`(?:^|[^\\w.-])${item.replace(/\./g, '\\.')}(?:[^\\w.-]|$)`, 'i')
    if (re.test(text)) found.add(item)
  }
  return [...found]
}

function sensitiveCategories(text) {
  const found = []
  const add = (name, re) => {
    if (re.test(text)) found.push(name)
  }
  add('dsh home', /(?:^|[\s'"=:@])~\/\.dsh(?:\/|[\s'"]|$)|(?:^|[\s'"=:@/])\.dsh(?:\/|[\s'"]|$)/)
  add('dotenv', new RegExp(`(?:^|${BOUND}|/)\\.env(?:\\.[\\w.-]+)?(?=$|[\\s'"])`))
  add('credentials', new RegExp(`(?:^|${BOUND}|/)\\.credentials\\.ya?ml(?=$|[\\s'"])`, 'i'))
  add('auth.json', new RegExp(`(?:^|${BOUND}|/)auth\\.json(?=$|[\\s'"])`))
  add('private key', new RegExp(`(?:^|${BOUND}|/)[^\\s'"/]+\\.(?:pem|key)(?=$|[\\s'"])`, 'i'))
  add('private key', new RegExp(`(?:^|${BOUND}|/)id_(?:rsa|ed25519|ecdsa|dsa)(?=$|[\\s'".])`))
  add('ssh', /(?:^|[\s'"=:@])~?\/?(?:[^\s'"]*\/)?\.ssh\//)
  add('session log', /(?:^|[\s'"=:@/])sessions\/[^\s'"]+\.(?:jsonl(?:\.zstd)?|log|txt)(?=$|[\s'"])/i)
  add('undohaven keys', /undohaven\/keys\.json/)
  add('cordis.patch.yml', /cordis\.patch\.yml(?:\.bak-\d+)?(?=$|[\s'"])/)
  return [...new Set(found)]
}

/**
 * Warn only when one command both names a public temp host and a sensitive path.
 * `undohaven drop .env` does not match: the file is sealed before it leaves the machine.
 */
export function inspectPublicUpload(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '')
  if (!text) return null
  const hosts = publicHostsIn(text)
  const categories = sensitiveCategories(text)
  if (hosts.length === 0 || categories.length === 0) return null
  const list = hosts.join(', ')
  return {
    hosts,
    categories,
    zh: `这会把敏感文件（${categories.join('、')}）上传到公开临时网盘（${list}）。拿到链接的人都能下载。改用 undohaven drop <文件>：本机加密，服务器只存密文，密钥在链接片段里，默认 1 小时后删除。`,
    en: `This would upload a sensitive file (${categories.join(', ')}) to a public temp host (${list}). Anyone with that URL can download it. Use undohaven drop <file>: encrypted on this machine, ciphertext only on the server, key in the link fragment, deleted after 1 hour by default.`,
  }
}

export function refusePublicUpload(value) {
  const hit = inspectPublicUpload(value)
  if (!hit) return null
  const error = new Error(`${hit.zh} / ${hit.en}`)
  error.code = 'public_temp_host'
  throw error
}
