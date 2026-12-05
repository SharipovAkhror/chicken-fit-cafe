import { execFileSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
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
const comparedFields = ['category', 'name', 'price', 'pricePerKg', 'unit', 'available', 'weight', 'isDeleted', 'needsReview']
const catalogId = (value) => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(value)
const catalogDate = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value))

function requireId(value) {
  if (!catalogId(value)) throw new Error('Некорректный идентификатор в публичном каталоге')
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

async function readEvidence(path, flag) {
  const content = await readFile(path, 'utf8').catch(() => { throw new Error(`${flag}: cannot read evidence file`) })
  let data
  try {
    data = JSON.parse(content.replace(/^\uFEFF/, ''))
  } catch {
    throw new Error(`${flag}: invalid JSON`)
  }
  if (flag === '--internal' && Array.isArray(data) && data.length === 1) data = data[0]?.catalog_export
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${flag}: expected a JSON object`)
  return data
}

function indexRows(rows, source, normalize) {
  if (!Array.isArray(rows)) throw new Error(`${source}: expected an array`)
  const result = new Map()
  for (const row of rows) {
    if (!catalogId(row?.id) || result.has(row.id)) throw new Error(`${source}: invalid or duplicate catalog ID`)
    result.set(row.id, normalize(row))
  }
  return result
}

function normalizeItem(row, source) {
  const local = source === 'local'
  const category = local ? row.categoryId : row.category_id
  const name = local ? row.nameRu : row.name_ru
  const pricePerKg = (local ? row.pricePerKg : row.price_per_kg) ?? null
  const weight = row.weight ?? null
  const isDeleted = local ? row.isDeleted : row.is_deleted
  const needsReview = local ? row.needsReview : row.needs_review
  if ((category !== null && !catalogId(category)) || typeof name !== 'string' || !name.trim() ||
      !Number.isSafeInteger(row.price) || row.price < 0 ||
      [pricePerKg, weight].some((value) => value !== null && !Number.isSafeInteger(value)) ||
      !['kg', 'portion'].includes(row.unit) || typeof row.available !== 'boolean' ||
      (source === 'internal' && [isDeleted, needsReview].some((value) => typeof value !== 'boolean'))) {
    throw new Error(`${source}: invalid catalog item`)
  }
  return {
    category, name, price: row.price, pricePerKg, unit: row.unit, available: row.available, weight,
    isDeleted: typeof isDeleted === 'boolean' && source !== 'public' ? isDeleted : undefined,
    needsReview: typeof needsReview === 'boolean' && source !== 'public' ? needsReview : undefined,
  }
}

function normalizeCatalog(items, categories, source) {
  return {
    items: indexRows(items, `${source} items`, (row) => normalizeItem(row, source)),
    categories: categories === undefined ? undefined : indexRows(categories, `${source} categories`, (row) => {
      if (source === 'internal' && typeof row.is_active !== 'boolean') throw new Error('internal: invalid catalog category')
      return source === 'local' ? row.isActive !== false : row.is_active !== false
    }),
  }
}

function catalogStates({ items, categories }) {
  const states = { archived: [], needsReview: [], inactiveOrMissingCategory: [], stopList: [], available: [] }
  for (const id of [...items.keys()].sort()) {
    const item = items.get(id)
    if (item.isDeleted) states.archived.push(id)
    else if (item.needsReview) states.needsReview.push(id)
    else if (item.category === null || (categories && categories.get(item.category) !== true)) states.inactiveOrMissingCategory.push(id)
    else if (!item.available) states.stopList.push(id)
    else states.available.push(id)
  }
  return states
}

function compareCatalogs(sources) {
  const ids = new Set(sources.flatMap(([, items]) => [...items.keys()]))
  const presence = new Map()
  const fieldDifferences = []
  for (const id of [...ids].sort()) {
    const rows = sources.flatMap(([source, items]) => items.has(id) ? [[source, items.get(id)]] : [])
    if (rows.length !== sources.length) {
      const key = rows.map(([source]) => source).join('+')
      const group = presence.get(key) ?? []
      group.push(id)
      presence.set(key, group)
    }
    const differences = comparedFields.flatMap((field) => {
      const values = rows.flatMap(([source, item]) => item[field] === undefined ? [] : [[source, item[field]]])
      return new Set(values.map(([, value]) => value)).size > 1 ? [[field, Object.fromEntries(values)]] : []
    })
    if (differences.length) fieldDifferences.push({ id, fields: Object.fromEntries(differences) })
  }
  return { presence: Object.fromEntries(presence), fieldDifferences }
}

function catalogQueue(outbox) {
  if (!Array.isArray(outbox)) throw new Error('backup: invalid outbox')
  const operations = new Map()
  let invalidCatalogIds = 0
  for (const row of outbox) {
    if (row?.kind !== 'menu.upsert' && row?.kind !== 'legacy.menu') continue
    if (!catalogId(row.entityId)) {
      invalidCatalogIds++
      continue
    }
    const key = `${row.kind}:${row.entityId}`
    const counts = operations.get(key) ?? { id: row.entityId, kind: row.kind, queued: 0, blocked: 0, obsoleteReconciliation: 0 }
    counts.queued++
    if (row.blocked === true) counts.blocked++
    const { payload } = row
    // Same signature as isObsoleteMenuReconciliation in the POS outbox.
    if (row.kind === 'menu.upsert' && typeof payload?.id === 'string' && payload.needsReview === true &&
        payload.available === false && Object.keys(payload).length === 3) counts.obsoleteReconciliation++
    operations.set(key, counts)
  }
  return { operations: [...operations.values()].sort((a, b) => a.id.localeCompare(b.id) || a.kind.localeCompare(b.kind)), invalidCatalogIds }
}

const legacyCatalogKeys = ['chickenfit_pos_menu_overrides_v1', 'chickenfit_pos_custom_items_v1',
  'chickenfit_pos_deleted_items_v1', 'chickenfit_outbox_menu_v1']

function summarizeBackup(backup) {
  if (backup?.format !== 'chickenfit-backup/1' || !catalogDate(backup.exportedAt) || !Array.isArray(backup.legacySnapshots) ||
      !backup.v2 || (backup.v2.categories !== undefined && !Array.isArray(backup.v2.categories))) {
    throw new Error('backup: expected chickenfit-backup/1')
  }
  const local = backup.v2.menu === undefined ? undefined : normalizeCatalog(backup.v2.menu, backup.v2.categories, 'local')
  return {
    local,
    summary: {
      exportedAt: backup.exportedAt,
      products: local?.items.size ?? null,
      categories: backup.v2.categories?.length ?? null,
      legacySnapshots: backup.legacySnapshots.length,
      legacySnapshotsWithCatalogKeys: backup.legacySnapshots.filter((snapshot) => snapshot?.keys &&
        legacyCatalogKeys.some((key) => Object.hasOwn(snapshot.keys, key))).length,
      catalogQueue: catalogQueue(backup.v2.outbox),
    },
  }
}

function reconcile(baseline, snapshot, internal, backup) {
  const sources = [['git', baseline]]
  let publicSummary, internalSummary, backupSummary
  if (snapshot) {
    if (!catalogDate(snapshot.capturedAt) || !Array.isArray(snapshot.categories)) throw new Error('public: invalid saved snapshot')
    const menu = normalizeCatalog(snapshot.items, snapshot.categories, 'public')
    sources.push(['public', menu.items])
    publicSummary = { capturedAt: snapshot.capturedAt, products: menu.items.size, categories: menu.categories.size,
      available: [...menu.items.values()].filter((item) => item.available).length }
  }
  if (internal) {
    if (internal.schema !== 'chickenfit-catalog-export/1' || !catalogDate(internal.capturedAt) || !Array.isArray(internal.categories)) {
      throw new Error('internal: expected chickenfit-catalog-export/1')
    }
    const menu = normalizeCatalog(internal.items, internal.categories, 'internal')
    const oldReconciliation = indexRows(internal.oldReconciliation, 'internal reconciliation', (row) => {
      if (!catalogDate(row.last_hidden_at) || !Number.isSafeInteger(row.event_count) || row.event_count < 1) {
        throw new Error('internal: invalid reconciliation event')
      }
      return { id: row.id, lastHiddenAt: row.last_hidden_at, eventCount: row.event_count }
    })
    sources.push(['internal', menu.items])
    internalSummary = { capturedAt: internal.capturedAt, products: menu.items.size, categories: menu.categories.size,
      inactiveCategories: [...menu.categories.keys()].filter((id) => !menu.categories.get(id)).sort(),
      states: catalogStates(menu), oldReconciliation: [...oldReconciliation.values()].sort((a, b) => a.id.localeCompare(b.id)) }
  }
  if (backup) {
    const { local, summary } = summarizeBackup(backup)
    if (local) sources.push(['local', local.items])
    backupSummary = summary
  }
  return { public: publicSummary, internal: internalSummary, backup: backupSummary, ...compareCatalogs(sources) }
}

async function audit() {
  const { values } = parseArgs({ options: {
    live: { type: 'boolean' }, snapshot: { type: 'string' }, history: { type: 'boolean' },
    saved: { type: 'string' }, internal: { type: 'string' }, backup: { type: 'string' },
  } })
  if (values.saved !== undefined && (values.live || values.snapshot !== undefined)) {
    throw new Error('--saved cannot be combined with --live or --snapshot')
  }
  const baseline = new Map(catalog('origin/main').map((item) => [item.id, item]))
  const versions = git('log', '--remotes=origin', '--format=%H', '--', 'content/menu.json').split('\n')
  const historical = new Map()
  for (const hash of versions) {
    for (const item of catalog(hash)) {
      if (!baseline.has(item.id) && !historical.has(item.id)) historical.set(item.id, hash.slice(0, 12))
    }
  }

  let live, publicSnapshot
  if (values.live || values.snapshot) {
    const snapshot = await readPublicMenu()
    publicSnapshot = snapshot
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

  let evidence
  if (values.saved !== undefined || values.internal !== undefined || values.backup !== undefined) {
    const [saved, internal, backup] = await Promise.all([
      values.saved === undefined ? publicSnapshot : readEvidence(values.saved, '--saved'),
      values.internal === undefined ? undefined : readEvidence(values.internal, '--internal'),
      values.backup === undefined ? undefined : readEvidence(values.backup, '--backup'),
    ])
    evidence = reconcile(baseline, saved, internal, backup)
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
    evidence,
    mainChanges,
  }, null, 2))
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) await audit()
