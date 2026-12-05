import { describe, expect, it, vi } from 'vitest'
import { supabaseApi } from '@/data/api'
import { LocalDb } from '@/data/local-db'
import { flushOutbox } from '@/data/outbox'
import { localShiftSummary, type Order, type Shift } from '@/domain/order'
import { cancelOrder, newOrder, pay } from '@/features/pos/actions'

vi.mock('@/features/app/runtime', () => ({ getEngine: () => ({ kick() {} }) }))

const shift: Shift = {
  id: 'drawer', cashierName: 'Кассир', openedAt: '2026-11-27T12:00:00Z', status: 'closed',
  initialCash: 10000, countedCash: 40000, closedAt: '2026-11-27T18:00:00Z',
}
const receipt: Order = {
  ...newOrder({ type: 'takeaway', cashierName: shift.cashierName, shiftId: shift.id, deviceId: 'test' }),
  number: '001', total: 40000, reopenedAt: '2026-11-27T17:00:00Z',
  reopenPaidAmount: 30000, reopenPaidMethod: 'cash',
}

describe('cash in reopened receipts', () => {
  it('keeps retained cash in the original drawer and deducts refunds in the recording drawer', () => {
    const nextShift: Shift = { ...shift, id: 'next-drawer', initialCash: 60000, status: 'open', closedAt: null }
    const refunded: Order = { ...receipt, status: 'cancelled', reopenRefundShiftId: nextShift.id }
    for (const order of [receipt, refunded]) {
      expect(localShiftSummary(shift, [order])).toMatchObject({
        cash_revenue: 0, expected_cash: 40000, retained_cash: 30000, refunded_cash: 0,
      })
    }
    expect(localShiftSummary(nextShift, [refunded])).toMatchObject({
      cash_revenue: 0, expected_cash: 30000, retained_cash: 0, refunded_cash: 30000,
    })
  })

  it('does not queue offline cancellation or repayment once the original drawer is closed', async () => {
    const db = new LocalDb(`shift-refund-${crypto.randomUUID()}`)
    try {
      await db.shifts.add(shift)
      await db.orders.add(receipt)
      await expect(pay(db, receipt, 'cash', 40000)).rejects.toThrow('Исходная смена закрыта')
      await expect(cancelOrder(db, receipt, 'Гость ушёл')).rejects.toThrow('Подтвердите возврат')
      expect(await db.outbox.count()).toBe(0)
      expect(await db.orders.get(receipt.id)).toMatchObject({ paymentStatus: 'unpaid', status: 'open' })
    } finally {
      await db.delete()
    }
  })
})

it('uses the open drawer for the first payment of a receipt from a closed shift', async () => {
  const db = new LocalDb(`shift-first-payment-${crypto.randomUUID()}`)
  const order: Order = { ...receipt, reopenedAt: null, reopenPaidAmount: null, reopenPaidMethod: null }
  const next: Shift = { ...shift, id: 'next-drawer', source: 'pos', status: 'open', closedAt: null, openedAt: '2026-11-30T12:00:00Z' }
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-11-30T13:00:00Z'))
  try {
    await db.shifts.add(shift)
    await db.orders.add(order)
    await expect(pay(db, order, 'cash', 40_000)).rejects.toThrow('Дождитесь открытия смены')
    expect(await db.outbox.count()).toBe(0)
    expect(await db.orders.get(order.id)).toMatchObject({ paymentStatus: 'unpaid' })

    await db.shifts.add(next)
    const paid = await pay(db, order, 'cash', 40_000)
    expect(paid).toMatchObject({ shiftId: next.id, paymentStatus: 'paid' })
    expect(localShiftSummary(shift, [paid]).cash_revenue).toBe(0)
    expect(localShiftSummary(next, [paid]).cash_revenue).toBe(40_000)
    expect((await db.outbox.toArray())[0].payload).toMatchObject({ shiftId: shift.id, paidAt: paid.paidAt })

    const api = { ...supabaseApi, applyMutation: async () => ({
      duplicate: true, result: { ignored: 'payment_shift_closed', status: null },
    }) }
    expect(await flushOutbox(db, api, 'token')).toMatchObject({
      sent: 1, needsFullPull: true, orderConflict: expect.stringContaining('Сверьте расчёт перед повторной оплатой'),
    })
    expect(await db.orders.get(order.id)).toMatchObject({
      shiftId: shift.id, total: 40_000, paymentStatus: 'unpaid', paidAt: null, status: 'open', dirty: true,
    })
    expect(await db.outbox.count()).toBe(0)
  } finally {
    vi.useRealTimers()
    await db.delete()
  }
})

it('rejects payment at the scheduled cutoff even before the till receives the closed shift', async () => {
  const db = new LocalDb(`shift-cutoff-${crypto.randomUUID()}`)
  const service: Shift = {
    ...shift, status: 'open', source: 'pos', closedAt: null, openedAt: '2026-11-29T12:00:00Z',
  }
  const night: Shift = { ...service, id: 'night-drawer', openedAt: '2026-11-29T18:00:00Z' }
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.setSystemTime(new Date(night.openedAt))
    const order: Order = {
      ...newOrder({ type: 'takeaway', cashierName: shift.cashierName, shiftId: service.id, deviceId: 'test' }),
      createdAt: '2026-11-29T17:59:00Z', total: 40_000,
    }
    await db.shifts.add(service)
    await expect(pay(db, order, 'cash', 40_000)).rejects.toThrow('Дождитесь открытия смены')
    expect(await db.outbox.count()).toBe(0)

    await db.shifts.add(night)
    await expect(pay(db, order, 'cash', 40_000)).resolves.toMatchObject({ shiftId: night.id, paymentStatus: 'paid' })

    vi.setSystemTime(new Date('2026-11-30T01:00:00Z'))
    const overnight = { ...order, id: crypto.randomUUID(), shiftId: night.id }
    await expect(pay(db, overnight, 'cash', 40_000)).rejects.toThrow('Дождитесь открытия смены')
    expect(await db.outbox.count()).toBe(1)
  } finally {
    vi.useRealTimers()
    await db.delete()
  }
})

it('uses the tender time in the offline report of a live receipt with no shift ID', () => {
  const paid: Order = {
    ...receipt, shiftId: null, source: 'pos', status: 'completed', paymentStatus: 'paid', paymentMethod: 'cash',
  }
  const normal: Shift = { ...shift, source: 'pos' }
  const inside = { ...paid, createdAt: '2026-11-27T11:59:00Z', paidAt: '2026-11-27T12:01:00Z' }
  const outside = { ...paid, createdAt: '2026-11-27T17:59:00Z', paidAt: '2026-11-27T18:00:00Z' }
  expect(localShiftSummary(normal, [inside, outside]).cash_revenue).toBe(40_000)
  expect(localShiftSummary(normal, [{ ...inside, source: 'legacy_rescue' }]).cash_revenue).toBe(0)
  expect(localShiftSummary({ ...shift, source: 'legacy_rescue' }, [inside]).cash_revenue).toBe(0)
})
