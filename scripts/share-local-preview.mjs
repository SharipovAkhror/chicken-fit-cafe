import { createServer, request } from 'node:http'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const upstream = new URL('http://127.0.0.1:3100')
const port = 3102
const username = 'review'
const accessFile = join(process.env.LOCALAPPDATA ?? '', 'ChickenFitPreview', 'review-access.json')
const prior = process.argv.includes('--resume') ? JSON.parse(await readFile(accessFile, 'utf8')) : null
const password = prior?.password ?? randomBytes(12).toString('base64url')
const until = prior ? Date.parse(prior.expiresAt) : Date.now() + 4 * 3600_000
if (!/^[A-Za-z0-9_-]{16}$/.test(password) || !Number.isFinite(until) || until <= Date.now()) throw new Error('Review access expired.')
const cookieValue = createHash('sha256').update('chickenfit-review-session:').update(password).digest('base64url')
const cookie = '__Host-cf-review'
const access = 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64')
const equals = (a, b) => typeof a === 'string' && a.length === b.length &&
  timingSafeEqual(Buffer.from(a, 'latin1'), Buffer.from(b, 'latin1'))
const paths = /^\/(?:pos\/?$|kds\/?$|_next\/|menu\/|pos-mark[.-]|pos\.webmanifest$|api\/pos-notice$|rest\/v1\/rpc\/|storage\/v1\/object\/)/

function authorize(outgoing) {
  outgoing.setHeader('Set-Cookie', `${cookie}=${cookieValue}; Path=/; Max-Age=${Math.max(0, Math.floor((until - Date.now()) / 1000))}; Secure; HttpOnly; SameSite=Lax`)
}

function accessPage(outgoing, failed = false) {
  outgoing.writeHead(failed ? 401 : 200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
  })
  outgoing.end(`<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Тестовая касса Chicken Fit</title>
    <style>
      html{background:#fbf1e6;color:#302820;font:18px/1.45 system-ui,sans-serif}
      main{max-width:23rem;margin:12vh auto 0;padding:20px}h1{font-size:1.5rem}
      form{display:grid;gap:14px}label{display:grid;gap:6px}input,button{font:inherit;border:1px solid #998d7f;border-radius:8px;padding:12px;min-width:0}
      button{background:#9b3d26;color:#fff;border:0;font-weight:700}p{margin:0;color:#8a251d}
    </style>
    <main><h1>Тестовая касса Chicken Fit</h1><form method="post" action="/access">
      <label>Пароль для просмотра<input type="password" name="password" autocomplete="current-password" required maxlength="64"></label>
      ${failed ? '<p role="alert">Проверьте пароль и повторите.</p>' : ''}
      <button type="submit">Открыть кассу</button>
    </form></main></html>`)
}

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
  const url = new URL(incoming.url ?? '/', site)
  if (url.origin !== site) { outgoing.writeHead(404); return outgoing.end('Not found.') }
  if (url.pathname === '/access') {
    if (incoming.method === 'GET') return accessPage(outgoing)
    if (incoming.method !== 'POST') { outgoing.writeHead(405); return outgoing.end() }
    let form = ''
    incoming.setEncoding('utf8')
    incoming.on('data', (chunk) => { if (form.length <= 1024) form += chunk })
    incoming.on('end', () => {
      if (form.length > 1024 || !equals(new URLSearchParams(form).get('password'), password)) return accessPage(outgoing, true)
      authorize(outgoing)
      outgoing.writeHead(303, { Location: '/pos' })
      outgoing.end()
    })
    return
  }
  const basic = equals(incoming.headers.authorization, access)
  const session = incoming.headers.cookie?.split('; ').find((part) => part.startsWith(cookie + '='))?.slice(cookie.length + 1)
  if (!basic && !equals(session, cookieValue)) {
    outgoing.setHeader('WWW-Authenticate', 'Basic realm="Chicken Fit review", charset="UTF-8"')
    outgoing.writeHead(401)
    return outgoing.end('Private Chicken Fit review.')
  }
  if (basic) authorize(outgoing)
  if (url.pathname !== '/' && !paths.test(url.pathname)) {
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
await writeFile(accessFile, JSON.stringify({
  username, password, expiresAt: new Date(until).toISOString(),
}, null, 2), 'utf8')
setTimeout(() => server.close(), until - Date.now()).unref()
console.log(`Protected review gateway on 127.0.0.1:${port}`)
