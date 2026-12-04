export function formatList(rows) {
  if (!rows.length) return 'No UndoHaven snapshots for OpenCode yet.'
  return rows.map((row) => `${row.id}  ${row.createdAt}  ${row.kind}`).join('\n')
}

export function formatSnapshot(snap) {
  if (snap.unchanged) return `No changes since snapshot ${snap.id} (${snap.files} files), so no new snapshot was needed.`
  return `Saved snapshot ${snap.id} (${snap.files} files${snap.cloud ? ', uploaded encrypted' : ', local only'}).`
}

export function formatUndo(result) {
  const skipped = (result.hardLinks || []).filter((item) => item.skipped).length
  const warning = skipped ? ` Skipped ${skipped} hard link(s) and did not write through them.` : ''
  return `Restored ${result.id} (${result.files.length} files). The state before this undo is saved as ${result.backup}.${warning}`
}

export function formatTake(result) {
  return `Wrote ${result.name} (${result.bytes} bytes) to ${result.path}`
}

export function formatDrop(result) {
  return `${result.url}\n${result.hint.en}`
}

export const DESCRIPTIONS = {
  snapshot: 'Save an encrypted UndoHaven snapshot of the OpenCode config (global config dir, the project .opencode dir, and project opencode.json/AGENTS.md). Use before changing agents, commands, plugins or settings.',
  list: 'List UndoHaven snapshots of the OpenCode config, oldest first, with ids.',
  undo: 'Restore the OpenCode config from an UndoHaven snapshot: the latest one, or the id you pass. The current state is saved first, so the undo can be undone.',
  drop: 'Seal a file on this machine and upload ciphertext only. No account. Returns a link whose key is in the fragment. Default expiry is 1 hour, then the ciphertext is deleted. Do not upload ~/.dsh, .env, keys, or session logs to a public temp host; use this tool.',
  take: 'Download an UndoHaven drop link and decrypt it locally. Pass the full URL, including the #k= fragment. The key is not sent to the server.',
}
