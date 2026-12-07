import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseYaml } from './yaml.js'

/**
 * Guard checks that read cordis.patch.yml without repeating its values.
 * MCP env and headers live in this file in plaintext. Restore UI, logs,
 * diffs, and telemetry may show a timestamp and key names only.
 */

export const PATCH_BACKUP = /^cordis\.patch\.yml\.bak-(\d+)$/

export const RENAMED_CONFIG_KEYS = Object.freeze([
  {
    key: 'modelSelectionSettings',
    replacement: 'modelSelection',
    plugin: '@deepseek-ai/dsh-tool-subagent',
    since: '0.2.3-alpha.3',
    discussion: 'https://github.com/deepseek-ai/deepseek-harness/discussions/15031',
  },
])

export const PATCH_SENSITIVE_NOTE = Object.freeze({
  zh: 'cordis.patch.yml 里有 MCP 的 env 和 headers，是明文。备份列表只给时间和有差异的键名，不显示文件内容。',
  en: 'cordis.patch.yml stores MCP env and headers in plaintext. A backup list shows the time and the names of differing keys, never the file contents.',
})

function versionCore(version) {
  const raw = String(version || '').trim().split('+')[0]
  const [main, pre = ''] = raw.split('-', 2)
  const nums = main.split('.').map((part) => {
    const matched = /^(\d+)/.exec(part)
    return matched ? Number(matched[1]) : 0
  })
  if (!pre) return { nums, preKind: 3, preNum: 0 }
  const matched = /^([A-Za-z]+)(?:\.(\d+))?/.exec(pre)
  const kind = (matched?.[1] || '').toLowerCase()
  const preKind = kind === 'alpha' ? 0 : kind === 'beta' ? 1 : kind === 'rc' ? 2 : 0
  return { nums, preKind, preNum: Number(matched?.[2] || 0) }
}

/** True when `version` is at least `since`. Null when `version` was not read. */
export function versionAtLeast(version, since) {
  if (!version || version === 'unknown') return null
  const left = versionCore(version)
  const right = versionCore(since)
  const len = Math.max(left.nums.length, right.nums.length)
  for (let i = 0; i < len; i += 1) {
    const delta = (left.nums[i] || 0) - (right.nums[i] || 0)
    if (delta > 0) return true
    if (delta < 0) return false
  }
  if (left.preKind !== right.preKind) return left.preKind > right.preKind
  return left.preNum >= right.preNum
}

function digest(value) {
  const hash = createHash('sha256')
  hash.update(stable(value))
  return hash.digest('hex')
}

function stable(value) {
  if (Array.isArray(value)) return `[${value.map((item) => stable(item)).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function leafPaths(value, path, paths) {
  if (Array.isArray(value)) {
    if (!value.length && path) paths.set(path, digest(value))
    value.forEach((item, index) => leafPaths(item, `${path}[${index}]`, paths))
    return
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value)
    if (!keys.length && path) paths.set(path, digest(value))
    for (const key of keys) leafPaths(value[key], path ? `${path}.${key}` : key, paths)
    return
  }
  if (path) paths.set(path, digest(value))
}

function rowPaths(parsed) {
  const paths = new Map()
  if (Array.isArray(parsed)) {
    parsed.forEach((row, index) => {
      const id = row && typeof row === 'object' && typeof row.id === 'string' ? row.id : String(index)
      leafPaths(row, id, paths)
    })
    return paths
  }
  leafPaths(parsed, '', paths)
  return paths
}

export function diffPatchKeyNames(beforeText, afterText) {
  let beforeParsed
  let afterParsed
  try {
    beforeParsed = parseYaml(String(beforeText || '').replace(/^\uFEFF/, ''))
  } catch {
    return { keys: [], added: [], removed: [], changed: [], unreadable: true }
  }
  try {
    afterParsed = parseYaml(String(afterText || '').replace(/^\uFEFF/, ''))
  } catch {
    return { keys: [], added: [], removed: [], changed: [], unreadable: true }
  }
  const before = rowPaths(beforeParsed)
  const after = rowPaths(afterParsed)
  const added = []
  const removed = []
  const changed = []
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    if (!before.has(key)) added.push(key)
    else if (!after.has(key)) removed.push(key)
    else if (before.get(key) !== after.get(key)) changed.push(key)
  }
  added.sort()
  removed.sort()
  changed.sort()
  return {
    keys: [...new Set([...added, ...removed, ...changed])].sort(),
    added,
    removed,
    changed,
    unreadable: false,
  }
}

function rowLabel(row) {
  const name = typeof row?.name === 'string' ? row.name : ''
  const id = typeof row?.id === 'string' ? row.id : ''
  return `${name} ${id}`
}

function rowMatches(row, rule) {
  if (!rule.plugin) return true
  const blob = rowLabel(row)
  const bare = rule.plugin.split('/').pop()
  return blob.includes(rule.plugin) || (bare && blob.includes(bare))
}

function collectKey(value, want, path, hits) {
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectKey(item, want, `${path}[${index}]`, hits))
    return
  }
  if (!value || typeof value !== 'object') return
  for (const [key, child] of Object.entries(value)) {
    const next = path ? `${path}.${key}` : key
    if (key === want) hits.push(next)
    if (key === 'env' || key === 'headers') {
      if (child && typeof child === 'object') collectKey(child, want, next, hits)
      continue
    }
    collectKey(child, want, next, hits)
  }
}

export function inspectRenamedConfigText(text, opts = {}) {
  let parsed
  try {
    parsed = parseYaml(String(text || '').replace(/^\uFEFF/, ''))
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const phase = opts.phase || 'after-upgrade'
  const findings = []
  for (const rule of RENAMED_CONFIG_KEYS) {
    const atLeast = versionAtLeast(opts.version, rule.since)
    if (atLeast === false) continue
    for (const row of parsed) {
      if (!row || typeof row !== 'object' || !rowMatches(row, rule)) continue
      const paths = []
      collectKey(row, rule.key, typeof row.id === 'string' ? row.id : rule.plugin, paths)
      for (const keyPath of paths) {
        findings.push({
          key: rule.key,
          replacement: rule.replacement,
          plugin: rule.plugin,
          since: rule.since,
          path: keyPath,
          phase,
          uncertain: atLeast === null,
          discussion: rule.discussion,
          profile: opts.profile || null,
        })
      }
    }
  }
  return findings
}

async function profileNames(dshHome) {
  let entries = []
  try {
    entries = await readdir(join(dshHome, 'profiles'), { withFileTypes: true })
  } catch {
    return []
  }
  return entries.filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && /^[\w.-]+$/.test(entry.name)).map((entry) => entry.name)
}

export async function scanRenamedConfig(dshHome, opts = {}) {
  const findings = []
  for (const profile of await profileNames(dshHome)) {
    let text = ''
    try {
      text = await readFile(join(dshHome, 'profiles', profile, 'cordis.patch.yml'), 'utf8')
    } catch {
      continue
    }
    const rows = inspectRenamedConfigText(text, { ...opts, profile })
    for (const row of rows) {
      findings.push({ ...row, file: `profiles/${profile}/cordis.patch.yml` })
    }
  }
  return findings
}

const READ_CAP = 2 * 1024 * 1024

/**
 * Restore view for cordis.patch.yml.bak-*. Timestamps and differing key
 * names only. The file body is not returned.
 */
export async function listPatchBackups(dshHome) {
  const backups = []
  for (const profile of await profileNames(dshHome)) {
    const dir = join(dshHome, 'profiles', profile)
    let names = []
    try {
      names = await readdir(dir)
    } catch {
      continue
    }
    let current = ''
    try {
      const buf = await readFile(join(dir, 'cordis.patch.yml'))
      current = buf.length > READ_CAP ? '' : buf.toString('utf8')
    } catch {
      current = ''
    }
    for (const name of names) {
      const match = PATCH_BACKUP.exec(name)
      if (!match) continue
      const stamp = Number(match[1])
      let bak = ''
      let tooBig = false
      try {
        const buf = await readFile(join(dir, name))
        if (buf.length > READ_CAP) tooBig = true
        else bak = buf.toString('utf8')
      } catch {
        continue
      }
      const diff = tooBig ? { keys: [], added: [], removed: [], changed: [], unreadable: true } : diffPatchKeyNames(bak, current)
      backups.push({
        profile,
        name,
        stamp,
        at: new Date(stamp).toISOString(),
        keys: diff.keys,
        added: diff.added,
        removed: diff.removed,
        changed: diff.changed,
        tooBig,
      })
    }
  }
  backups.sort((a, b) => b.stamp - a.stamp)
  return backups
}
