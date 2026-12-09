import { describe, expect, it } from 'vitest'
import { addItem, cartSubtotal, computeTotals, changeDue, mergeCarts, setQty } from '@/domain/cart'
import { formatSum, roundUZS } from '@/domain/money'

describe('cart', () => {
  it('склеивает одинаковые позиции, но не миксы и не позиции с комментарием', () => {
    let c = addItem([], { id: 'a', name: 'A', price: 1000 })
    c = addItem(c, { id: 'a', name: 'A', price: 1000 })
    c = addItem(c, { id: 'a', name: 'A', price: 1000, notes: 'без лука' })
    expect(c).toHaveLength(2)
    expect(c[0].qty).toBe(2)
    expect(cartSubtotal(c)).toBe(3000)
    expect(setQty(c, 0, 0)).toHaveLength(1)
  })
  it('итоги: скидка % или сумма (берётся большая), доставка, сдача', () => {
    const c = addItem([], { id: 'a', name: 'A', price: 50000, qty: 2 })
    const t = computeTotals(c, 10, 0, 0)
    expect(t).toMatchObject({ subtotal: 100000, discountAmount: 10000, total: 90000 })
    expect(computeTotals(c, 0, 0, 15000).total).toBe(115000)
    expect(changeDue(90000, 100000)).toBe(10000)
  })
  it('ценовые варианты и старые цены остаются разными строками при добавлении и переносе', () => {
    const medium = { id: 'espresso', name: 'Эспрессо (M)', price: 15000, pricedVariantId: 'm' }
    const large = { ...medium, name: 'Эспрессо (L)', price: 17000, pricedVariantId: 'l' }
    const extraLarge = { ...large, name: 'Эспрессо (XL)', price: 20000, pricedVariantId: 'xl' }
    let cart = addItem(addItem(addItem([], medium), large), extraLarge)
    expect(cartSubtotal(cart)).toBe(52000)
    cart = addItem(cart, medium)
    const changed = { ...large, price: 18000 }
    const equalSurcharge = { ...large, name: 'Эспрессо (Высокий)', pricedVariantId: 'tall' }
    const merged = mergeCarts(cart, addItem(addItem([], changed), equalSurcharge))
    expect(merged.map(({ pricedVariantId, price, originalPrice, qty }) => [pricedVariantId, price, originalPrice, qty])).toEqual([
      ['m', 15000, 15000, 2], ['l', 17000, 17000, 1], ['xl', 20000, 20000, 1],
      ['l', 18000, 18000, 1], ['tall', 17000, 17000, 1],
    ])
  })
  it('деньги', () => {
    expect(roundUZS(1234.6)).toBe(1235)
    expect(formatSum(1234567).replace(/\s/g, ' ')).toBe('1 234 567 сум')
  })
})
