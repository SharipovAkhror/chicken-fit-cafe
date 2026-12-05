import { describe, expect, it, vi } from 'vitest'
import { LocalDb } from '@/data/local-db'
import { applyPull } from '@/data/sync'
import { saveMenuItem, updateMenuItem } from '@/features/pos/actions'

vi.mock('@/features/app/runtime', () => ({ getEngine: () => ({ kick() {} }) }))

const product = { id: 'custom-atomic', nameRu: 'Суп', categoryId: 'soups', price: 20000, available: true, isKitchen: true, unit: 'portion' }

describe('local catalog writes', () => {
  it('rolls back the product and category when storing the outbox entry fails', async () => {
    const db = new LocalDb(`catalog-${crypto.randomUUID()}`)
    vi.spyOn(db.outbox, 'add').mockRejectedValueOnce(new Error('IndexedDB quota'))
    await expect(saveMenuItem(db, product, 'Супы', null)).rejects.toThrow()
    expect(await db.menu.count()).toBe(0)
    expect(await db.categories.count()).toBe(0)
    expect(await db.outbox.count()).toBe(0)
  })

  it('preserves a pending edit and its archive flag after a pull', async () => {
    const db = new LocalDb(`catalog-${crypto.randomUUID()}`)
    await saveMenuItem(db, product, 'Супы', null)
    await updateMenuItem(db, product.id, { isDeleted: true })
    await applyPull(db, {
      server_time: new Date().toISOString(), staff: { id: 'test', name: 'Admin', role: 'admin' },
      orders: [], shifts: [], categories: [], tables: [],
      menu: [{ id: product.id, category_id: 'soups', name_ru: 'Старая цена', price: 10000, is_deleted: false }],
    })
    expect(await db.menu.get(product.id)).toMatchObject({ nameRu: product.nameRu, price: 20000, isDeleted: true })
    expect(await db.outbox.orderBy('seq').toArray()).toMatchObject([
      { kind: 'menu.upsert', entityId: product.id, payload: { price: 20000 } },
      { kind: 'menu.upsert', entityId: product.id, payload: { isDeleted: true } },
    ])
  })
})
