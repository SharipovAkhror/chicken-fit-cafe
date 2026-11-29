import { describe, expect, it } from 'vitest'
import type { CartItem } from '@/domain/cart'
import type { Order } from '@/domain/order'
import { kindOf } from '@/domain/product'
import { preferredWeights } from '@/domain/weight-presets'

const date = '2026-11-28T12:00:00Z'
const since = Date.parse('2026-11-27T12:00:00Z')
function sale(weights: number[], changes: Partial<Order> = {}): Order {
  const items: CartItem[] = weights.map((weightKg) => ({ id: 'chicken-1kg', name: 'Курица', qty: 1, price: 1, originalPrice: 1, weightKg }))
  return { id: 'sale', number: '1', type: 'dine_in', paymentStatus: 'paid', status: 'completed', items, subtotal: 1,
    total: 1, discountPercent: 0, discountAmount: 0, deliveryFee: 0, createdAt: date, updatedAt: date, ...changes }
}

describe('Повторяемый вес и фиксированные гарниры', () => {
  it('выбирает частые веса товара из недавних оплат', () => {
    expect(preferredWeights([
      sale([.75, .5, .8]), sale([.75, .75, .5]), sale([.3]), sale([.3]),
      sale([1, 1], { paymentStatus: 'unpaid' }),
      sale([1, 1], { status: 'cancelled' }),
      sale([1, 1], { paidAt: '2026-11-22T12:00:00Z' }),
      sale([1, 1], { paidAt: 'invalid' }),
    ], 'chicken-1kg', since)).toEqual([750, 300, 500])
    expect(preferredWeights([sale([.75, .75])], 'different-dish', since)).toEqual([])
  })

  it('добавляет живые фиксированные позиции без диалога гарнира', () => {
    expect(kindOf({ id: 'side-portion-half', nameRu: 'пюре 100гр', price: 4000, kind: 'side_mix' })).toBe('portion')
    expect(kindOf({ id: 'side-portion-full', nameRu: 'гречка 100 гр', price: 4000 })).toBe('portion')
    expect(kindOf({ id: 'side-portion-half', nameRu: 'Гарнир (Полпорции)', price: 23000 })).toBe('side_mix')
  })
})
