import { listenDropServer } from '../packages/core/src/drop-worker.js'

const port = Number(process.env.PORT || 8787)
const server = await listenDropServer({ port })
console.log(server.url)
console.log(`node packages/cli/bin/undohaven.js drop <file> --api ${server.url}`)
await new Promise(() => {})
