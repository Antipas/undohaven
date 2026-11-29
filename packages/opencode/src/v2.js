import { DEFAULT_RISKY_TOOLS, list, shouldSnapshotBeforeTool, snapshot, undo, withTimeout } from './engine.js'
import { refusePublicUpload } from './guard-upload.js'
import { DESCRIPTIONS, formatDrop, formatList, formatSnapshot, formatTake, formatUndo } from './text.js'
import { dropFile, takeDrop } from 'undohaven-core'

const EMPTY = { type: 'object', properties: {}, additionalProperties: false }
const UNDO_INPUT = {
  type: 'object',
  properties: { id: { type: 'string', description: 'Snapshot id from undohaven_list. Omit for the latest.' } },
  additionalProperties: false,
}
const DROP_INPUT = {
  type: 'object',
  additionalProperties: false,
  required: ['path'],
  properties: {
    path: { type: 'string', description: 'File to seal and upload. No account. The key stays in the link fragment.' },
    hours: { type: 'integer', enum: [1, 6, 24, 48], description: 'Delete after this many hours. Default 1.' },
  },
}
const TAKE_INPUT = {
  type: 'object',
  additionalProperties: false,
  required: ['url'],
  properties: {
    url: { type: 'string', description: 'Full drop link, including the #k= fragment. The key is not sent to the server.' },
    output: { type: 'string', description: 'Where to write the file. Defaults to the sealed file name in the current directory.' },
  },
}

// OpenCode 2.x setup(ctx), as in @opencode/plugin Plugin.define. Tool input uses
// plain JSON Schema, which the 2.x tool schema accepts, so no runtime import is needed.
export async function setup(ctx) {
  const options = ctx.options || {}
  const opts = {
    configDir: options.configDir,
    dataDir: options.dataDir,
    projectDir: options.projectDir || ctx.location?.directory,
    riskyTools: Array.isArray(options.riskyTools) ? options.riskyTools : DEFAULT_RISKY_TOOLS,
    apiBase: options.apiBase,
  }
  const sessions = new Set()
  const guard = async (kind, tags) => {
    try {
      return await withTimeout(snapshot({ ...opts, kind, tags }))
    } catch {
      return null
    }
  }

  await ctx.tool.transform((tools) => {
    tools.add({
      name: 'undohaven_snapshot',
      description: DESCRIPTIONS.snapshot,
      input: EMPTY,
      execute: async () => ({ content: formatSnapshot(await snapshot({ ...opts, kind: 'manual', tags: ['tool'] })) }),
    })
    tools.add({
      name: 'undohaven_list',
      description: DESCRIPTIONS.list,
      input: EMPTY,
      execute: async () => ({ content: formatList(await list(opts)) }),
    })
    tools.add({
      name: 'undohaven_undo',
      description: DESCRIPTIONS.undo,
      input: UNDO_INPUT,
      execute: async (input) => ({ content: formatUndo(await undo({ ...opts, id: input?.id || undefined })) }),
    })
    tools.add({
      name: 'undohaven_drop',
      description: DESCRIPTIONS.drop,
      input: DROP_INPUT,
      execute: async (input) => ({ content: formatDrop(await dropFile(input.path, { apiBase: opts.apiBase, expiryHours: input.hours })) }),
    })
    tools.add({
      name: 'undohaven_take',
      description: DESCRIPTIONS.take,
      input: TAKE_INPUT,
      execute: async (input) => ({ content: formatTake(await takeDrop(input.url, { apiBase: opts.apiBase, output: input.output })) }),
    })
  })

  if (options.snapshotOnPrompt !== false && ctx.session?.hook) {
    await ctx.session.hook('prompt', async (event) => {
      const key = event?.sessionID || 'session'
      if (sessions.has(key)) return
      sessions.add(key)
      await guard('session', [`session:${key}`])
    })
  }
  if (ctx.tool?.hook) {
    await ctx.tool.hook('execute.before', async (event) => {
      refusePublicUpload({ tool: event?.tool, input: event?.input })
      if (options.snapshotBeforeTool === false) return
      if (!shouldSnapshotBeforeTool(event?.tool, event?.input, opts)) return
      await guard('before-tool', [`tool:${event.tool}`])
    })
  }
}
