import { describe, expect, it, vi } from 'vitest'
import { LocalDb } from '@/data/local-db'
import { applyPull } from '@/data/sync'
import type { Api } from '@/data/api'
import { ServerError } from '@/data/api'
import { catalogAckKey, flushOutbox } from '@/data/outbox'
import { saveMenuItem, stageMenuItem, updateMenuItem } from '@/features/pos/actions'
import { buildBackup, restoreBackup } from '@/features/rescue/backup'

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

  it('keeps the published image and pending draft across backup and an ambiguous reply', async () => {
    const db = new LocalDb(`catalog-${crypto.randomUUID()}`)
    const published = { ...product, imageUrl: '/old.webp', sortOrder: 1, isDeleted: false, needsReview: false }
    await db.menu.put(published)
    const edit = { ...product, imageUrl: '/new.webp' }
    const id = await stageMenuItem(db, edit, 'Супы', published)
    await expect(stageMenuItem(db, edit, 'Супы', published)).resolves.toBe(id)
    await expect(stageMenuItem(db, { ...edit, price: 21000 }, 'Супы', published)).rejects.toThrow('ждёт ответа')
    expect(await db.menu.get(product.id)).toMatchObject({ imageUrl: '/old.webp' })
    const firstReply = vi.fn().mockRejectedValueOnce(new ServerError('Offline', false))
    await flushOutbox(db, { applyMutation: firstReply } as unknown as Api, 'tok')
    const restored = new LocalDb(`restore-${crypto.randomUUID()}`)
    await restoreBackup(restored, await buildBackup(db))
    expect(await restored.menu.get(product.id)).toMatchObject({ imageUrl: '/old.webp' })
    expect(await restored.outbox.where('mutationId').equals(id).first()).toMatchObject({
      attempts: 1, catalogDraft: { item: { imageUrl: '/new.webp' } },
    })
    const duplicate = vi.fn().mockResolvedValue({ duplicate: true, result: { id: product.id } })
    await flushOutbox(restored, { applyMutation: duplicate } as unknown as Api, 'tok')
    expect(duplicate).toHaveBeenCalledWith('tok', id, 'menu.upsert', expect.objectContaining({ imageUrl: '/new.webp' }))
    expect(await restored.kv.get(catalogAckKey(product.id))).toMatchObject({ value: id })
    expect(await restored.outbox.count()).toBe(0)
    expect(await restored.menu.get(product.id)).toMatchObject({ imageUrl: '/old.webp' })
  })

  it('accepts newer server state during a rejected edit and admits a corrected draft with a fresh id', async () => {
    const db = new LocalDb(`catalog-${crypto.randomUUID()}`)
    const published = { ...product, imageUrl: '/old.webp', sortOrder: 1, isDeleted: false, needsReview: false }
    await db.menu.put(published)
    const id = await stageMenuItem(db, { ...product, imageUrl: '/candidate.webp' }, 'Супы', published)
    const applyMutation = vi.fn().mockRejectedValue(new ServerError('duplicate_name', true, '23505'))
    await flushOutbox(db, { applyMutation } as unknown as Api, 'tok')
    expect(await db.outbox.where('mutationId').equals(id).first()).toMatchObject({ blocked: true, catalogRejected: true })
    expect(await db.kv.get(catalogAckKey(product.id))).toBeUndefined()
    await applyPull(db, {
      server_time: new Date().toISOString(), staff: { id: 'test', name: 'Admin', role: 'admin' },
      orders: [], shifts: [], categories: [], tables: [],
      menu: [{ id: product.id, category_id: 'soups', name_ru: 'Версия с другой кассы', price: 15000, image_url: '/server.webp' }],
    })
    expect(await db.menu.get(product.id)).toMatchObject({ imageUrl: '/server.webp', price: 15000 })
    const fixed = await stageMenuItem(db, { ...product, nameRu: 'Исправленное имя', imageUrl: '/candidate.webp' }, 'Супы', published)
    expect(fixed).not.toBe(id)
    expect(await db.outbox.where('mutationId').equals(id).count()).toBe(0)
  })

  it('retries unchanged drafts after restored permission and holds expired ones even with zero attempts', async () => {
    const db = new LocalDb(`catalog-${crypto.randomUUID()}`)
    const id = await stageMenuItem(db, product, 'Супы', null)
    const applyMutation = vi.fn().mockRejectedValue(new ServerError('forbidden', true, '42501'))
    for (let attempt = 0; attempt < 3; attempt++) {
      await flushOutbox(db, { applyMutation } as unknown as Api, 'tok', () => Date.now() + attempt * 30_000)
    }
    expect(await db.outbox.where('mutationId').equals(id).first()).toMatchObject({ blocked: true, catalogRejected: false })
    await expect(stageMenuItem(db, product, 'Супы', null)).resolves.toBe(id)
    expect(await db.outbox.where('mutationId').equals(id).first()).toMatchObject({ attempts: 0, blocked: false })

    const old = new Date(Date.now() - 60 * 86_400_000).toISOString()
    await db.outbox.where('mutationId').equals(id).modify({ createdAt: old })
    applyMutation.mockClear()
    await flushOutbox(db, { applyMutation } as unknown as Api, 'tok')
    expect(applyMutation).not.toHaveBeenCalled()
    expect(await db.outbox.where('mutationId').equals(id).first()).toMatchObject({ blocked: true })
  })
})
