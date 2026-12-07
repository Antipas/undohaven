import { randomBytes } from 'node:crypto'
import { copyFile, lstat, mkdir, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/**
 * A restore or repair must not write through a hard link. pnpm store entries
 * are hard links; writing the path mutates the other names of that inode,
 * including files outside the workspace.
 * https://github.com/deepseek-ai/deepseek-harness/discussions/14801
 *
 * nlink > 1 on a regular file: unlink this directory entry first. The other
 * names keep the old bytes. If unlink fails, the caller skips the path.
 */
export async function releaseHardLink(abs) {
  let info
  try {
    info = await lstat(abs)
  } catch (error) {
    if (error.code === 'ENOENT') return { ok: true, released: false, nlink: 0 }
    throw error
  }
  if (!info.isFile()) return { ok: true, released: false, nlink: info.nlink }
  const mode = info.mode & 0o777
  if (info.nlink <= 1) return { ok: true, released: false, nlink: info.nlink, mode }
  try {
    await unlink(abs)
  } catch (error) {
    return {
      ok: false,
      released: false,
      skipped: true,
      nlink: info.nlink,
      mode,
      warning: `Skipped hard link nlink ${info.nlink} (${error.code || 'unlink failed'}). The file was not written, so other names of that inode stay as they are.`,
    }
  }
  return { ok: true, released: true, nlink: info.nlink, mode }
}

export async function writeReplacing(abs, data, mode) {
  const gate = await releaseHardLink(abs)
  if (!gate.ok) return gate
  const useMode = (typeof mode === 'number' ? mode & 0o777 : gate.mode) || 0o600
  await mkdir(dirname(abs), { recursive: true })
  const tmp = `${abs}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await writeFile(tmp, data, { mode: useMode })
    await rename(tmp, abs)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
  return gate
}

/**
 * Keep the original bytes beside the path, then replace the path.
 * A hard link is copied to `corrupt` and unlinked. It is not renamed onto the
 * shared inode, and it is not written through.
 */
export async function preserveThenReplace(abs, bytes, mode, corrupt) {
  const info = await lstat(abs)
  const useMode = mode || (info.mode & 0o777) || 0o600
  if (info.isFile() && info.nlink > 1) {
    await copyFile(abs, corrupt)
    try {
      await unlink(abs)
    } catch (error) {
      await rm(corrupt, { force: true }).catch(() => {})
      const failure = new Error(`Skipped hard link nlink ${info.nlink} (${error.code || 'unlink failed'}). The file was not written.`)
      failure.code = 'hard_link'
      failure.nlink = info.nlink
      throw failure
    }
    try {
      const { atomicWrite } = await import('./store.js')
      await atomicWrite(abs, bytes, useMode)
    } catch (error) {
      await copyFile(corrupt, abs).catch(() => {})
      throw error
    }
    return { released: true, nlink: info.nlink, corrupt }
  }
  await rename(abs, corrupt)
  try {
    const { atomicWrite } = await import('./store.js')
    await atomicWrite(abs, bytes, useMode)
  } catch (error) {
    await rename(corrupt, abs).catch(() => {})
    throw error
  }
  return { released: false, nlink: info.nlink, corrupt }
}
