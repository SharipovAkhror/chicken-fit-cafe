import { describe, expect, it, vi } from 'vitest'
import { LocalDb } from '@/data/local-db'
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
