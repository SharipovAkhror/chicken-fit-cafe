import { describe, expect, it, vi } from 'vitest'
vi.mock('@/features/app/runtime', () => ({ getEngine: () => ({ kick() {} }) }))
import { LocalDb } from '@/data/local-db'
import { enqueue } from '@/data/outbox'
import { orderToPayload } from '@/data/mappers'
import { discardUnsyncedOrder, hasUnsynced, newOrder, pay, saveDraftLocal } from '@/features/pos/actions'

describe('stuck paid order that never reached server (№062)', () => {
  it('can be discarded locally with its outbox rows', async () => {
    const db = new LocalDb(`t-${Math.random()}`); await db.open()
    const o = { ...newOrder({ type: 'takeaway', cashierName: 'K', deviceId: 'd' }), total: 89_999_999_910,
      paymentStatus: 'paid' as const, status: 'completed' as const, paymentMethod: 'cash' as const, paidAt: new Date().toISOString() }
    // Reproduce a local-only receipt from a client that predates the amount limit.
    await db.orders.put(o)
    await enqueue(db, 'order.upsert', o.id, orderToPayload(o))
    expect(await hasUnsynced(db, o.id)).toBe(true)
    await discardUnsyncedOrder(db, o.id)
    expect(await db.orders.get(o.id)).toBeUndefined()
    expect(await hasUnsynced(db, o.id)).toBe(false)
    db.close()
  })

  it('keeps an invalid payment as an editable draft and accepts the corrected amount', async () => {
    const db = new LocalDb(`t-${Math.random()}`); await db.open()
    const order = { ...newOrder({ type: 'takeaway', cashierName: 'K', deviceId: 'd' }), subtotal: 1_000_000_000, total: 1_000_000_000 }
    await saveDraftLocal(db, order)
    await expect(pay(db, order, 'cash', null)).rejects.toThrow('50 000 000')
    expect(await db.outbox.count()).toBe(0)
    expect(await db.orders.get(order.id)).toMatchObject({ paymentStatus: 'unpaid', dirty: true })
    const corrected = { ...order, subtotal: 19000, total: 19000 }
    await saveDraftLocal(db, corrected)
    await expect(pay(db, corrected, 'cash', 1_000_000_000)).rejects.toThrow('50 000 000')
    expect(await db.outbox.count()).toBe(0)
    expect(await pay(db, corrected, 'cash', 20000)).toMatchObject({ paymentStatus: 'paid', changeAmount: 1000 })
    expect(await db.outbox.count()).toBe(1)
    db.close()
  })
})
