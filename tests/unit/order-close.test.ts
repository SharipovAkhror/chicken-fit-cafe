/**
 * Регрессия прод-инцидента 04.10.2026: «заказы не закрываются».
 * Заказ с кухонными позициями оплачивали сразу (без «Кухня») → pay() ставил status='sent', и заказ оставался
 * активным до «Выдано» на экране кухни, которым кафе не пользуется: стол занят, «С собой» копились, стол открывал
 * оплаченный (заблокированный) заказ. Теперь оплата закрывает заказ.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
vi.mock('@/features/app/runtime', () => ({ getEngine: () => ({ kick() {} }) }))
import { LocalDb } from '@/data/local-db'
import { pendingEntityIds } from '@/data/outbox'
import { cancelOrder, mergeOrders, pay, sendToKitchen, newOrder } from '@/features/pos/actions'
import { displayStatus, isActive, isClosed, isKitchenVisible, statusAfterPayment, type Order } from '@/domain/order'

const kitchenItem = { id: 'combo', name: 'Супер Комбо Chicken', price: 45000, originalPrice: 45000, qty: 1, isKitchen: true }
const base = (p: Partial<Order> = {}): Order => ({
  ...newOrder({ type: 'dine_in', tableId: '3', cashierName: 'Кассир 1', deviceId: 'd' }),
  items: [kitchenItem as never], subtotal: 45000, total: 45000, ...p,
})

describe('закрытие заказа оплатой', () => {
  it('оплаченный заказ со статусом кухни «sent» (как 17 заказов на проде) — закрыт, стол свободен, на кухне не висит', () => {
    const stuck = base({ number: '013', status: 'sent', paymentStatus: 'paid', paymentMethod: 'cash' })
    expect(isActive(stuck)).toBe(false)
    expect(isClosed(stuck)).toBe(true)
    expect(displayStatus(stuck)).toBe('Закрыт')
    expect(isKitchenVisible(stuck)).toBe(false)
  })
  it('неоплаченный заказ активен; отправленный на кухню — виден кухне', () => {
    expect(isActive(base())).toBe(true)
    expect(isKitchenVisible(base({ status: 'sent' }))).toBe(true)
    expect(displayStatus(base({ status: 'sent' }))).toBe('На кухне')
  })
  it('отменённый — не активен и не «Закрыт»', () => {
    const c = base({ status: 'cancelled', paymentStatus: 'unpaid' })
    expect(isActive(c)).toBe(false)
    expect(isClosed(c)).toBe(false)
    expect(displayStatus(c)).toBe('Отменён')
  })
  it('статус после оплаты: completed; если кухня уже готовит — остаётся у кухни', () => {
    for (const s of ['open', 'served', 'completed'] as const) expect(statusAfterPayment(base({ status: s }))).toBe('completed')
    expect(statusAfterPayment(base({ status: 'sent' }))).toBe('sent')
    expect(statusAfterPayment(base({ status: 'cooking' }))).toBe('cooking')
    expect(statusAfterPayment(base({ status: 'ready' }))).toBe('ready')
    expect(statusAfterPayment(base({ status: 'cancelled' }))).toBe('cancelled')
  })
})

describe('pay() в IndexedDB + outbox', () => {
  let db: LocalDb
  beforeEach(async () => { db = new LocalDb(`t-${Math.random()}`); await db.open() })

  it('оплата сразу (без «Кухня») закрывает заказ и отправляет completed+paid на сервер', async () => {
    const o = await pay(db, base(), 'cash', 50000)
    expect(o.status).toBe('completed')
    expect(o.paymentStatus).toBe('paid')
    expect(o.changeAmount).toBe(5000)
    expect(isActive((await db.orders.get(o.id))!)).toBe(false)
    const q = await db.outbox.toArray()
    expect(q.at(-1)!.payload).toMatchObject({ id: o.id, status: 'completed', paymentStatus: 'paid', paymentMethod: 'cash' })
  })
  it('«Кухня» → оплата освобождает стол, сохраняя заказ на кухне', async () => {
    const sent = await sendToKitchen(db, base())
    expect(isActive(sent)).toBe(true)
    const paid = await pay(db, sent, 'click_payme', null)
    expect(paid.status).toBe('sent')
    expect(isActive(paid)).toBe(false)
    expect(isKitchenVisible(paid)).toBe(true)
  })

  it('отправка вместе с оплатой закрывает счёт и сохраняет кухонный заказ одной мутацией', async () => {
    const paid = await pay(db, base(), 'cash', 50000, true)
    expect(isActive(paid)).toBe(false)
    expect(isKitchenVisible(paid)).toBe(true)
    expect(paid.changeAmount).toBe(5000)
    expect(await db.orders.get(paid.id)).toEqual(paid)
    expect(await db.outbox.toArray()).toMatchObject([{ kind: 'order.upsert', payload: {
      status: 'sent', paymentStatus: 'paid', kitchenSentAt: paid.kitchenSentAt,
    } }])
  })

  it('отправка вместе с оплатой не сбрасывает начатую готовку', async () => {
    const draft = base()
    const kitchenSentAt = draft.createdAt
    await db.orders.put({ ...draft, status: 'cooking', kitchenSentAt })
    const paid = await pay(db, draft, 'click_payme', null, true)
    expect(paid).toMatchObject({ status: 'cooking', kitchenSentAt })
  })

  it('устаревший экран не отправляет и не отменяет уже оплаченный заказ', async () => {
    const draft = base()
    await pay(db, draft, 'cash', 50000)
    await expect(sendToKitchen(db, draft)).rejects.toThrow('Заказ уже изменён')
    await expect(cancelOrder(db, draft, 'Гость ушёл')).rejects.toThrow('Заказ уже изменён')
    expect(await db.orders.get(draft.id)).toMatchObject({ paymentStatus: 'paid', status: 'completed' })
    expect(await db.outbox.count()).toBe(1)
  })

  it('объединение занимает одну мутацию и блокирует оплату, пока она не доставлена', async () => {
    const target = base({ number: '123' })
    const source = base({ number: '124', tableId: '4' })
    await db.orders.bulkPut([target, source])
    const merged = await mergeOrders(db, target, source, 'Стол 4')
    expect(merged.total).toBe(90000)
    expect(await db.orders.get(source.id)).toMatchObject({ status: 'cancelled' })
    expect(await db.outbox.toArray()).toMatchObject([{ kind: 'order.merge', entityId: target.id, payload: { sourceId: source.id } }])
    expect(await pendingEntityIds(db)).toEqual(new Set([target.id, source.id]))
    await expect(pay(db, merged, 'cash', 90000)).rejects.toThrow('Дождитесь синхронизации')
    expect(await db.outbox.count()).toBe(1)
  })
})
