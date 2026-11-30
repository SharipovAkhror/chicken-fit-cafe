import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'

const audit = fileURLToPath(new URL('../../scripts/audit-catalog.mjs', import.meta.url))
const capturedAt = '2026-11-29T16:06:38.154Z'
const privateMarker = 'PRIVATE_DATA_MUST_NEVER_BE_PRINTED'

test('reconciles saved catalog sources and summarizes only catalog backup evidence', async () => {
  const item = { id: 'catalog-audit-fixture', category_id: 'test-category', name_ru: 'Test product',
    price: 10000, unit: 'portion', available: true, weight: null }
  const category = { id: 'test-category', is_active: true }
  const internalItem = { ...item, price: 11000, is_deleted: false, needs_review: false }
  const sources = {
    saved: { capturedAt, categories: [category], items: [item] },
    internal: [{ catalog_export: {
      schema: 'chickenfit-catalog-export/1', capturedAt,
      categories: [category, { id: 'inactive-category', is_active: false }],
      items: [internalItem, { ...internalItem, id: 'archived-item', is_deleted: true },
        { ...internalItem, id: 'review-item', needs_review: true, available: false },
        { ...internalItem, id: 'inactive-item', category_id: 'inactive-category' },
        { ...internalItem, id: 'stop-list-item', available: false }],
      oldReconciliation: [{ id: 'review-item', last_hidden_at: capturedAt, event_count: 2 }],
    } }],
    backup: {
      format: 'chickenfit-backup/1', exportedAt: capturedAt, deviceId: privateMarker,
      legacySnapshots: [{ keys: { chickenfit_pos_custom_items_v1: privateMarker, 'cf-pos-user': privateMarker } }],
      v2: {
        menu: [{ id: item.id, categoryId: item.category_id, nameRu: item.name_ru, price: 12000, unit: item.unit,
          weight: null, available: true, customer: privateMarker }],
        categories: [{ id: category.id, isActive: true }],
        orders: [{ customerPhone: privateMarker }], shifts: [{ id: privateMarker }],
        outbox: [
          { kind: 'order.upsert', entityId: privateMarker, payload: { customerPhone: privateMarker } },
          { kind: 'menu.upsert', entityId: item.id, payload: { id: item.id, needsReview: true, available: false } },
          { kind: 'menu.upsert', entityId: item.id, blocked: true, lastError: privateMarker, payload: { id: item.id, detail: privateMarker } },
          { kind: 'legacy.menu', entityId: item.id, payload: { id: item.id, detail: privateMarker } },
        ],
      },
    },
  }
  const directory = await mkdtemp(join(tmpdir(), 'chickenfit-catalog-audit-'))
  const files = Object.entries(sources).map(([source, data]) => ({ source, data, path: join(directory, `${source}.json`) }))
  try {
    await Promise.all(files.map(({ path, data }) => writeFile(path, JSON.stringify(data))))
    const output = execFileSync(process.execPath, [audit, ...files.flatMap(({ source, path }) => [`--${source}`, path])], { encoding: 'utf8' })
    const { evidence, live } = JSON.parse(output)
    expect(live).toBeUndefined()
    expect(output).not.toContain(privateMarker)
    expect(evidence.presence['public+internal+local']).toEqual([item.id])
    expect(evidence.presence.internal).toEqual(['archived-item', 'inactive-item', 'review-item', 'stop-list-item'])
    expect(evidence.fieldDifferences).toContainEqual({ id: item.id, fields: { price: { public: 10000, internal: 11000, local: 12000 } } })
    expect(evidence.internal.states).toEqual({ archived: ['archived-item'], needsReview: ['review-item'],
      inactiveOrMissingCategory: ['inactive-item'], stopList: ['stop-list-item'], available: [item.id] })
    expect(evidence.internal.oldReconciliation).toEqual([{ id: 'review-item', lastHiddenAt: capturedAt, eventCount: 2 }])
    expect(evidence.backup.legacySnapshotsWithCatalogKeys).toBe(1)
    expect(evidence.backup.catalogQueue.operations).toEqual([
      { id: item.id, kind: 'legacy.menu', queued: 1, blocked: 0, obsoleteReconciliation: 0 },
      { id: item.id, kind: 'menu.upsert', queued: 2, blocked: 1, obsoleteReconciliation: 1 },
    ])
  } finally {
    await Promise.all(files.map(({ path }) => rm(path, { force: true })))
    await rmdir(directory)
  }
})
