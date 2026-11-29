import { createServer, request } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const upstream = new URL('http://127.0.0.1:3100')
const port = 3102
const username = 'review'
const password = randomBytes(12).toString('base64url')
const cookieValue = randomBytes(24).toString('base64url')
const cookie = '__Host-cf-review'
const access = 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64')
const until = Date.now() + 4 * 3600_000
const equals = (a, b) => typeof a === 'string' && a.length === b.length &&
  timingSafeEqual(Buffer.from(a, 'latin1'), Buffer.from(b, 'latin1'))
const paths = /^\/(?:pos\/?$|kds\/?$|_next\/|menu\/|pos-mark[.-]|pos\.webmanifest$|api\/pos-notice$|rest\/v1\/rpc\/|storage\/v1\/object\/)/

const server = createServer((incoming, outgoing) => {
  outgoing.setHeader('Cache-Control', 'private, no-store')
  outgoing.setHeader('X-Robots-Tag', 'noindex, nofollow')
  if (Date.now() >= until) { outgoing.writeHead(410); return outgoing.end('Review expired.') }
  const host = incoming.headers.host ?? ''
  const site = host === `127.0.0.1:${port}` ? `http://${host}`
    : /^[a-z0-9-]+\.trycloudflare\.com$/i.test(host) ? `https://${host}` : null
  if (!site || (incoming.headers.origin && incoming.headers.origin !== site)) {
    outgoing.writeHead(403)
    return outgoing.end('Invalid origin.')
  }
  const basic = equals(incoming.headers.authorization, access)
  const session = incoming.headers.cookie?.split('; ').find((part) => part.startsWith(cookie + '='))?.slice(cookie.length + 1)
  if (!basic && !equals(session, cookieValue)) {
    outgoing.setHeader('WWW-Authenticate', 'Basic realm="Chicken Fit review", charset="UTF-8"')
    outgoing.writeHead(401)
    return outgoing.end('Private Chicken Fit review.')
  }
  if (basic) {
    outgoing.setHeader('Set-Cookie', `${cookie}=${cookieValue}; Path=/; Max-Age=${Math.max(0, Math.floor((until - Date.now()) / 1000))}; Secure; HttpOnly; SameSite=Lax`)
  }
  const url = new URL(incoming.url ?? '/', site)
  if (url.origin !== site || (url.pathname !== '/' && !paths.test(url.pathname))) {
    outgoing.writeHead(404)
    return outgoing.end('Not found.')
  }
  if (url.pathname === '/') { outgoing.writeHead(302, { Location: '/pos' }); return outgoing.end() }

  const headers = { ...incoming.headers, host: upstream.host }
  for (const name of Object.keys(headers)) {
    if (name.startsWith('x-forwarded-') || name.startsWith('cf-') || ['connection', 'cookie'].includes(name)) delete headers[name]
  }
  if (basic) delete headers.authorization
  if (headers.origin) headers.origin = upstream.origin
  const proxy = request(new URL(url.pathname + url.search, upstream), { method: incoming.method, headers, timeout: 15_000 }, (response) => {
    const responseHeaders = { ...response.headers }
    for (const name of ['set-cookie', 'connection', 'cache-control', 'x-robots-tag']) delete responseHeaders[name]
    outgoing.writeHead(response.statusCode ?? 502, responseHeaders)
    response.pipe(outgoing)
  })
  proxy.on('timeout', () => proxy.destroy())
  proxy.on('error', () => {
    if (!outgoing.headersSent) outgoing.writeHead(502)
    outgoing.end('Chicken Fit review is starting. Try again in a moment.')
  })
  incoming.pipe(proxy)
})

await new Promise((resolve, reject) => server.listen(port, '127.0.0.1', resolve).once('error', reject))
await writeFile(join(process.env.LOCALAPPDATA ?? '', 'ChickenFitPreview', 'review-access.json'), JSON.stringify({
  username, password, expiresAt: new Date(until).toISOString(),
}, null, 2), 'utf8')
setTimeout(() => server.close(), until - Date.now()).unref()
console.log(`Protected review gateway on 127.0.0.1:${port}`)
