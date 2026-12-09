import { afterEach, describe, expect, it, vi } from 'vitest'
import { supabaseApi, type Api, type PullResult } from '@/data/api'
import { readKitchenTickets } from '@/data/kitchen'
import { LocalDb } from '@/data/local-db'
import { enqueue, flushOutbox } from '@/data/outbox'
import { applyPull } from '@/data/sync'

const base: PullResult = {
  server_time: '2026-11-29T15:00:00Z', staff: { id: 'k', name: 'Кухня', role: 'kitchen' },
  orders: [], shifts: [], menu: [], categories: [], tables: [],
}
const order = {
  id: 'order', order_number: '8', order_type: 'delivery', status: 'sent', payment_status: 'paid',
  created_at: base.server_time, updated_at: base.server_time, kitchen_sent_at: base.server_time,
  total_amount: 15000, customer_phone: '5550100', delivery_address: 'fixture',
  items: [{ id: 'dish', name: 'Обед', qty: 1, price: 12000, isKitchen: true, notes: 'Без лука' },
    { id: 'drink', name: 'Чай', qty: 1, price: 3000, isKitchen: false }],
}

const stores: LocalDb[] = []
function openStore() {
  const db = new LocalDb(crypto.randomUUID())
  stores.push(db)
  return db
}

afterEach(async () => {
  await Promise.all(stores.splice(0).map((db) => db.delete()))
})

describe('kitchen role cache', () => {
  it('preserves the full cashier order while caching kitchen-only lines by staff', async () => {
    const db = openStore()
    await applyPull(db, { ...base, orders: [order], staff: { id: 'cash', name: 'Касса', role: 'cashier' } }, true)
    await applyPull(db, { ...base, orders: [order] }, true)
    const cashier = await db.orders.get(order.id)
    expect(cashier).toMatchObject({ total: 15000, customerPhone: '5550100', items: order.items })
    const [ticket] = await readKitchenTickets(db, 'k') ?? []
    expect(ticket).not.toHaveProperty('customerPhone')
    expect(ticket.items[0]).not.toHaveProperty('price')
    expect(ticket.items).toHaveLength(1)
    expect(ticket.items[0]).toMatchObject({ name: 'Обед', notes: 'Без лука' })
    expect(await readKitchenTickets(db, 'another-kitchen')).toBeUndefined()
    await applyPull(db, { ...base, orders: [{ ...order, status: 'completed', items: [] }] })
    expect(await readKitchenTickets(db, 'k')).toEqual([])
    expect(await db.orders.get(order.id)).toEqual(cashier)
  })

  it('leaves cashier mutations queued while sending kitchen status updates', async () => {
    const db = openStore()
    await enqueue(db, 'menu.upsert', 'menu', { id: 'menu' }, 'menu-mutation')
    await enqueue(db, 'order.set_status', 'ticket', { id: 'ticket', status: 'cooking' }, 'kitchen-mutation')
    const applyMutation = vi.fn<Api['applyMutation']>().mockResolvedValue({ duplicate: false, result: {} })
    const result = await flushOutbox(db, { ...supabaseApi, applyMutation }, 'kitchen-token', undefined, true)
    expect(result.sent).toBe(1)
    expect(applyMutation).toHaveBeenCalledWith('kitchen-token', 'kitchen-mutation', 'order.set_status', { id: 'ticket', status: 'cooking' })
    expect(await db.outbox.toArray()).toMatchObject([{ mutationId: 'menu-mutation', attempts: 0 }])
  })
})
