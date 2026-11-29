import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
const catalog = (ref) => JSON.parse(git('show', `${ref}:content/menu.json`)).categories.flatMap((c) => c.items)
const baseline = new Set(catalog('origin/main').map((item) => item.id))
const versions = git('log', '--remotes=origin', '--format=%H', '--', 'content/menu.json').split('\n')
const historical = new Map()
for (const hash of versions) {
  for (const item of catalog(hash)) {
    if (!baseline.has(item.id) && !historical.has(item.id)) historical.set(item.id, hash.slice(0, 12))
  }
}

let live
if (process.argv.includes('--live')) {
  const { chromium } = await import('playwright')
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const page = await browser.newPage()
    await page.route('**/*', (route) => {
      const request = route.request()
      const isCatalog = new URL(request.url()).pathname === '/rest/v1/rpc/public_menu'
      return request.method() === 'GET' || request.method() === 'OPTIONS' || isCatalog ? route.continue() : route.abort()
    })
    const [response] = await Promise.all([
      page.waitForResponse((response) => new URL(response.url()).pathname === '/rest/v1/rpc/public_menu', { timeout: 20_000 }),
      page.goto('https://chicken-fit-cafe.vercel.app/', { waitUntil: 'domcontentloaded' }),
    ])
    if (!response.ok()) throw new Error(`public_menu returned HTTP ${response.status()}`)
    const data = await response.json()
    if (!Array.isArray(data.items) || !Array.isArray(data.categories)) throw new Error('Invalid public menu data')
    const categories = new Set(data.categories.map((category) => category.id))
    const items = data.items.filter((item) => categories.has(item.category_id))
    const ids = new Set(items.map((item) => item.id))
    live = {
      products: items.length,
      available: items.filter((item) => item.available !== false).length,
      categories: categories.size,
      onlyInLiveMenu: [...ids].filter((id) => !baseline.has(id)).sort(),
      baselineAbsentFromLiveMenu: [...baseline].filter((id) => !ids.has(id)).sort(),
      historicalAbsentFromLiveMenu: [...historical.keys()].filter((id) => !ids.has(id)).sort(),
    }
  } finally {
    await browser.close()
  }
}
console.log(JSON.stringify({
  baseline: baseline.size,
  versions: versions.length,
  historicalOnly: Object.fromEntries([...historical].sort(([left], [right]) => left.localeCompare(right))),
  live,
}, null, 2))
