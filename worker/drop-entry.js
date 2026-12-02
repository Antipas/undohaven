/**
 * Reference entry for a local Worker. Production mounts handleDropRequest
 * inside the existing undohaven Worker. This file does not deploy anything.
 * Bind CHUNKS to the existing R2 bucket undohaven-chunks.
 * Bind DB to the existing D1 database and apply migrations/drops.sql by hand.
 */
import { createD1DropStore, handleDropRequest } from '../packages/core/src/drop-worker.js'

export default {
  async fetch(request, env) {
    const bucket = env.CHUNKS || env.BUCKET || env.R2
    const response = await handleDropRequest(request, {
      store: createD1DropStore(env.DB, bucket),
      publicBase: env.PUBLIC_BASE || new URL(request.url).origin,
      ipSalt: env.DROP_IP_SALT || 'undohaven-drop-v1',
    })
    return response || new Response('not found', { status: 404, headers: { 'cache-control': 'no-store' } })
  },
}
