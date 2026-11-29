import { execFileSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const root = fileURLToPath(new URL('..', import.meta.url))
const storefront = 'https://chicken-fit-cafe.vercel.app'
const dataOrigin = 'https://ikvontqurgzopdmsdmla.supabase.co'
const publicMenuPath = '/rest/v1/rpc/public_menu'
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
const catalog = (ref) => JSON.parse(git('show', `${ref}:content/menu.json`)).categories.flatMap((c) => c.items.map((item) => ({
  id: item.id, category: c.id, name: item.name.ru, price: item.price, available: item.available !== false, weight: item.weight ?? null,
})))
const columnsChanged = (before, after) => Object.keys(before).filter((field) => before[field] !== after[field])

function requireId(value) {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(value)) throw new Error('Некорректный идентификатор в публичном каталоге')
  return value
}

function requireTitle(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Отсутствует название в публичном каталоге')
  return value
}

function nonnegativeInt(value) {
  if (value == null) return null
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Некорректное число в публичном каталоге')
  return value
}

const optionalText = (s) => typeof s === 'string' ? s : null
const imageUrl = (value) => {
  if (typeof value !== 'string') return null
  const url = new URL(value, storefront)
  if (value.startsWith('/menu/') && url.origin === storefront && url.pathname.startsWith('/menu/')) return url.pathname
  if (url.origin === dataOrigin && url.pathname.startsWith('/storage/v1/object/public/menu-photos/')) return url.origin + url.pathname
  return null
}

export async function readPublicMenu() {
  const { chromium } = await import('playwright')
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const page = await browser.newPage()
    const endpoint = dataOrigin + publicMenuPath
    await page.route('**/*', (route) => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.origin === storefront && request.method() === 'GET') return route.continue()
      if (url.origin === dataOrigin && url.pathname === publicMenuPath && ['POST', 'OPTIONS'].includes(request.method())) return route.continue()
      return route.abort()
    })
    const [response] = await Promise.all([
      page.waitForResponse((reply) => reply.url() === endpoint && reply.request().method() === 'POST', { timeout: 20_000 }),
      page.goto(storefront, { waitUntil: 'domcontentloaded' }),
    ])
    if (!response.ok()) throw new Error(`public_menu HTTP ${response.status()}`)
    const body = await response.text()
    const data = JSON.parse(body)
    if (!Array.isArray(data.items) || !Array.isArray(data.categories) || !data.items.length || !data.categories.length) {
      throw new Error('Публичный каталог пуст или получен в неизвестном формате')
    }
    const categories = data.categories.map((category) => ({
      id: requireId(category.id),
      title_ru: requireTitle(category.title_ru),
      title_uz: optionalText(category.title_uz),
      title_en: optionalText(category.title_en),
      sort_order: nonnegativeInt(category.sort_order) ?? 0,
    }))
    const categoryIds = new Set(categories.map((category) => category.id))
    const items = data.items.filter((item) => categoryIds.has(item.category_id)).map((item) => ({
      id: requireId(item.id),
      category_id: item.category_id,
      name_ru: requireTitle(item.name_ru),
      name_uz: optionalText(item.name_uz),
      name_en: optionalText(item.name_en),
      description_ru: optionalText(item.description_ru),
      price: nonnegativeInt(item.price),
      price_per_kg: nonnegativeInt(item.price_per_kg),
      unit: item.unit === 'kg' ? 'kg' : 'portion',
      image_url: imageUrl(item.image_url),
      available: item.available !== false,
      weight: nonnegativeInt(item.weight),
      kcal: nonnegativeInt(item.kcal),
      sort_order: nonnegativeInt(item.sort_order) ?? 0,
    }))
    if (categories.length !== categoryIds.size || !items.length || items.length !== new Set(items.map((item) => item.id)).size ||
        items.some((item) => item.price == null)) throw new Error('Дубли или неполные строки в публичном каталоге')
    return {
      source: endpoint, capturedAt: new Date().toISOString(), categories, items,
      responseBytes: Buffer.byteLength(body), excludedCategoryRows: data.items.length - items.length,
    }
  } finally {
    await browser.close()
  }
}

async function audit() {
  const { values } = parseArgs({ options: { live: { type: 'boolean' }, snapshot: { type: 'string' }, history: { type: 'boolean' } } })
  const baseline = new Map(catalog('origin/main').map((item) => [item.id, item]))
  const versions = git('log', '--remotes=origin', '--format=%H', '--', 'content/menu.json').split('\n')
  const historical = new Map()
  for (const hash of versions) {
    for (const item of catalog(hash)) {
      if (!baseline.has(item.id) && !historical.has(item.id)) historical.set(item.id, hash.slice(0, 12))
    }
  }

  let live
  if (values.live || values.snapshot) {
    const snapshot = await readPublicMenu()
    const { source, capturedAt, items, categories, responseBytes, excludedCategoryRows } = snapshot
    const ids = new Set(items.map((item) => item.id))
    live = {
      source, capturedAt, responseBytes, excludedCategoryRows,
      products: items.length,
      available: items.filter((item) => item.available).length,
      categories: categories.length,
      onlyInLiveMenu: [...ids].filter((id) => !baseline.has(id)).sort(),
      baselineAbsentFromLiveMenu: [...baseline.keys()].filter((id) => !ids.has(id)).sort(),
      historicalAbsentFromLiveMenu: [...historical.keys()].filter((id) => !ids.has(id)).sort(),
      changedFromBaseline: items.flatMap((item) => {
        const before = baseline.get(item.id)
        if (!before) return []
        const after = { id: item.id, category: item.category_id, name: item.name_ru, price: item.price, available: item.available, weight: item.weight }
        const fields = columnsChanged(before, after)
        return fields.length ? [{ id: item.id, changes: Object.fromEntries(fields.map((field) => [field, [before[field], after[field]]])) }] : []
      }),
      units: Object.fromEntries([...new Set(items.map((item) => item.unit))].map((unit) => [unit, items.filter((item) => item.unit === unit).length])),
    }
    if (values.snapshot) await writeFile(values.snapshot, JSON.stringify(snapshot, null, 2) + '\n', { flag: 'wx' })
  }

  let mainChanges
  if (values.history) {
    let previous = new Map()
    mainChanges = []
    for (const hash of git('log', '--first-parent', '--reverse', '--format=%H', 'origin/main', '--', 'content/menu.json').split('\n')) {
      const next = new Map(catalog(hash).map((item) => [item.id, item]))
      const added = [...next.values()].filter((item) => !previous.has(item.id)).map(({ id, name }) => ({ id, name }))
      const removed = [...previous.values()].filter((item) => !next.has(item.id)).map(({ id, name }) => ({ id, name }))
      const edited = [...next.values()].flatMap((item) => {
        const before = previous.get(item.id)
        if (!before) return []
        const fields = columnsChanged(before, item)
        return fields.length ? [{ id: item.id, fields }] : []
      })
      if (added.length || removed.length || edited.length) mainChanges.push({ commit: hash.slice(0, 12), added, removed, edited })
      previous = next
    }
  }
  console.log(JSON.stringify({
    baseline: baseline.size,
    versions: versions.length,
    historicalOnly: Object.fromEntries([...historical].sort(([left], [right]) => left.localeCompare(right))),
    live,
    mainChanges,
  }, null, 2))
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) await audit()
