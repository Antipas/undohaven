import { createServer } from 'node:http'
import { renderPath } from './render.js'

const port = Number(process.env.PORT || 8788)

const server = createServer((req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${port}`)
  const body = renderPath(url.pathname, {
    langHeader: req.headers['accept-language'] || '',
    currency: url.searchParams.get('currency') || undefined,
  })
  if (body == null) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('not found')
    return
  }
  const type = url.pathname.endsWith('.xml')
    ? 'application/xml; charset=utf-8'
    : url.pathname.endsWith('.txt')
      ? 'text/plain; charset=utf-8'
      : 'text/html; charset=utf-8'
  res.writeHead(200, { 'content-type': type })
  res.end(body)
})

server.listen(port, '127.0.0.1', () => {
  console.log(`UndoHaven marketing pages on http://127.0.0.1:${port}`)
})
