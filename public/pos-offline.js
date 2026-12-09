const shellCache = 'chickenfit-pos-shell-v1'
const posUrl = new URL('/pos', self.location.origin).href
let preparation

function staticAsset(value) {
  const url = new URL(value, self.location.origin)
  return url.origin === self.location.origin && /^\/_next\/static\/.+\.(?:js|css|woff2?)$/.test(url.pathname) ? url.href : null
}

async function prepare(assets) {
  // A protected review URL needs its same-origin cookie to load this static shell.
  const response = await fetch(posUrl, { cache: 'no-store', redirect: 'error', credentials: 'same-origin',
    headers: { Accept: 'text/html' } })
  if (!response.ok || !response.headers.get('content-type')?.includes('text/html')) {
    throw new Error('POS shell is unavailable')
  }
  const html = await response.clone().text()
  const entryPoints = [...html.matchAll(/(?:src|href)="(\/_next\/static\/[^"]+)"/g)]
    .map((match) => staticAsset(match[1])).filter(Boolean)
  if (!entryPoints.some((url) => new URL(url).pathname.endsWith('.js'))) throw new Error('POS entry scripts are missing')
  const urls = new Set([...entryPoints, ...assets.slice(0, 150).map(staticAsset).filter(Boolean)])
  const cache = await caches.open(shellCache)
  const missing = []
  for (const url of urls) {
    if (!(await cache.match(url))) missing.push(new Request(url, { credentials: 'same-origin', redirect: 'error' }))
  }
  if (missing.length) await cache.addAll(missing)
  // Commit the document only after all of its boot assets have been stored.
  await cache.put(posUrl, response)
}

self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()))

self.addEventListener('message', (event) => {
  if (event.source?.url !== posUrl || event.data?.type !== 'prepare-pos' || !Array.isArray(event.data.assets)) return
  preparation ??= prepare(event.data.assets).finally(() => { preparation = undefined })
  event.waitUntil(preparation.then(
    () => event.ports[0]?.postMessage({ ready: true }),
    () => event.ports[0]?.postMessage({ ready: false }),
  ))
})

self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET') return
  if (request.mode === 'navigate' && request.url === posUrl) {
    event.respondWith((async () => {
      try {
        const live = await fetch(request, { signal: AbortSignal.timeout(4_000) })
        if (live.status < 500) return live
      } catch { /* The cached shell can still open a configured till. */ }
      const cache = await caches.open(shellCache)
      return await cache.match(posUrl) ?? Response.error()
    })())
  } else if (staticAsset(request.url)) {
    event.respondWith((async () => {
      const cache = await caches.open(shellCache)
      return await cache.match(request) ?? fetch(request)
    })())
  }
})
