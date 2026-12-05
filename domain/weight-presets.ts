import { gramsOf, MAX_GRAMS } from './cart'
import type { Order } from './order'

export function preferredWeights(orders: Order[], productId: string, since: number): number[] {
  const counts = new Map<number, number>()
  for (const order of orders) {
    const paidAt = Date.parse(order.paidAt ?? order.createdAt)
    if (order.paymentStatus !== 'paid' || order.status === 'cancelled' || !Number.isFinite(paidAt) || paidAt < since) continue
    for (const item of order.items) {
      if (item.id !== productId) continue
      const grams = gramsOf(item)
      if (grams > 0 && grams <= MAX_GRAMS) counts.set(grams, (counts.get(grams) ?? 0) + 1)
    }
  }
  return [...counts].filter(([, count]) => count >= 2).sort(([a, ac], [b, bc]) => bc - ac || a - b).slice(0, 3).map(([grams]) => grams)
}
