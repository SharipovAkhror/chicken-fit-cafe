'use client'
import { ChevronRight, Flame, Layers, Plus, Scale, SlidersHorizontal, UtensilsCrossed } from 'lucide-react'
import { useState } from 'react'
import type { MenuItemRow } from '@/data/local-db'
import { formatUZS } from '@/domain/money'
import { hasOptions, kindOf, pricePerKgOf } from '@/domain/product'

import { thumbOf } from './photo'
export { thumbOf }

/** Один спокойный индикатор типа: иконка + слово, приглушённым цветом. */
export function TypeIndicator({ item, reserve = true }: { item: MenuItemRow; reserve?: boolean }) {
  const k = kindOf(item)
  const opts = hasOptions(item)
  const parts: Array<[React.ReactNode, string]> = []
  if (k === 'weighted') parts.push([<Scale key="w" size={14} aria-hidden />, 'на вес'])
  if (k === 'with_side') parts.push([<UtensilsCrossed key="s" size={14} aria-hidden />, 'гарнир на выбор'])
  if (k === 'side_mix') parts.push([<Layers key="m" size={14} aria-hidden />, 'микс'])
  if (opts && k !== 'with_side') parts.push([<SlidersHorizontal key="o" size={14} aria-hidden />, 'варианты'])
  if (!parts.length) return reserve ? <span className="pcard-type" /> : null
  return <span className="pcard-type">{parts[0][0]}{parts.map((p) => p[1]).join(' · ')}</span>
}
export function ProductCard({ item, qty, onAdd, locked, hit, pulse }: {
  item: MenuItemRow; qty: number; onAdd: () => void; locked: boolean; hit?: number; pulse?: number
}) {
  const k = kindOf(item)
  const img = thumbOf(item.imageUrl)
  const [brokenImage, setBrokenImage] = useState<string | null>(null)
  const price = formatUZS(k === 'weighted' ? pricePerKgOf(item) : item.price)
  const unit = k === 'weighted' ? 'сум/кг' : 'сум'
  const configures = k !== 'portion' || hasOptions(item)
  const canAdd = item.available && !locked
  return (
    <button type="button" className="pcard order-product" data-in={qty > 0 || undefined} data-pulse={pulse ? pulse % 2 : undefined} aria-disabled={!canAdd} onClick={() => canAdd && onAdd()}
      aria-label={`${item.nameRu}, ${price} ${unit}${item.available ? '' : ', нет в наличии'}${qty ? `, в заказе ${qty}` : ''}`} title={item.nameRu}>
      {img && img !== brokenImage && (
        <img className="pcard-img" src={img} alt="" loading="lazy" decoding="async" onError={() => setBrokenImage(img)} />
      )}
      {/* key={qty}: бейдж «подпрыгивает» на каждом добавлении — подтверждение без звука и тостов */}
      <span className="pcard-body">
        <span className="pcard-name">{item.nameRu}</span>
        <TypeIndicator item={item} reserve={false} />
        <span className="pcard-foot">
          {item.available ? <span className="pcard-price">{price} <small>{unit}</small></span> : <span className="order-product-unavailable">Нет в наличии</span>}
          {!!hit && <span className="order-product-hit" title={`Сегодня продано: ${hit}`}><Flame size={15} aria-hidden /></span>}
        </span>
      </span>
      {canAdd && <span className="order-product-action" aria-hidden>{configures ? <ChevronRight size={20} /> : <Plus size={20} />}</span>}
      {qty > 0 && <span key={qty} className="pcard-qty" aria-hidden>{qty}</span>}
    </button>
  )
}
