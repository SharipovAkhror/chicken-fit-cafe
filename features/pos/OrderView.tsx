'use client'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import type { LocalDb } from '@/data/local-db'
import { hasPendingMerge } from '@/data/outbox'
import { ArrowLeft, ArrowRightLeft, Ban, CheckCircle2, ChefHat, Clock3, Coffee, Flame, HandPlatter, LayoutGrid, Minus, MoreHorizontal, Plus, Printer, ReceiptText, RotateCcw, Salad, Search, ShoppingBasket, Soup, StickyNote, Truck, Utensils, Wallet, Wheat, X } from 'lucide-react'
import { addItem, baseName, cartCount, gramsOf, isPriceOverridden, lineTotal, orderAmountAllowed, ORDER_AMOUNT_ERROR, setQty, updateLine } from '@/domain/cart'
import { PAYMENT_LABEL, TYPE_LABEL, amountDue, displayStatus, isActive, isClosed, prepaidOf, type Order, type PaymentMethod } from '@/domain/order'
import { formatUZS } from '@/domain/money'
import { kindOf, optionsOf, hasOptions, pricedVariantPrice, pricePerKgOf, type ProductOptions } from '@/domain/product'
import { PORTION, portionOf, type PortionSize } from '@/domain/garnish'
import type { MenuItemRow } from '@/data/local-db'
import { useRuntime, useSyncState } from '@/features/app/runtime'
import { Modal, Money } from './common'
import { PaymentDialog } from './PaymentDialog'
import { markPrecheck, pay, pushOrderDraft, saveDraftLocal, saveMenuItem, saveOrder, sendToKitchen, withTotals } from './actions'
import { printJob } from './print'
import { useActiveOrders, useMenu, useTables } from './useData'
import { GarnishDialog } from './GarnishDialog'
import { ProductCard } from './ProductCard'
import { LinePanel, OptionsDialog, QuickProductDialog, TransferDialog, WeightAdd, type QuickProduct } from './ItemDialogs'
import { uuidv4 } from '@/domain/ids'
import { CancelOrderDialog, ReopenOrderDialog } from './OrderActions'
import { useNow } from './Insights'
import { toast } from './toast'
import { daySales, dayOf, durationLabel, timerTone } from '@/domain/metrics'
import { preferredWeights } from '@/domain/weight-presets'
import { useDeliveryHandoffs } from './DeliveryDesk'
import './order-workspace.css'

const NO_ORDERS: Order[] = []
const deliveryClock = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Asia/Samarkand', hour: '2-digit', minute: '2-digit' })
const CATEGORY_ICONS: Record<string, typeof Flame> = {
  chicken: Flame, breakfast: Wheat, soups: Soup, mains: Utensils, sides: HandPlatter, salads: Salad, drinks: Coffee,
}

type Pending = { kind: 'garnish' | 'portion' | 'weight' | 'options'; item: MenuItemRow } | null

/** В чеке на экране — без процентов и граммов микса (они нужны кухне и печатаются в тикете). */
const shortNote = (name: string, notes?: string, mix?: boolean) => {
  if (!notes || !mix) return notes
  const t = notes.split(', ').map((p) => p.replace(/\s\d+%/g, '').replace(/\s*\(\d+\s?г\)/g, '').trim()).filter((p) => p && !name.includes(p)).join(', ')
  return t || undefined
}

/** Таймеры отправки черновиков (вне React: id заказа -> таймер). */
const draftTimers = new Map<string, { t: ReturnType<typeof setTimeout>; onNumber: (n: string) => void }>()
async function pushDraft(db: LocalDb, id: string, onNumber?: (n: string) => void) {
  draftTimers.delete(id)
  const saved = await pushOrderDraft(db, id)
  if (saved) onNumber?.(saved.number)
}
function scheduleDraftPush(db: LocalDb, id: string, onNumber: (n: string) => void) {
  const prev = draftTimers.get(id)
  if (prev) clearTimeout(prev.t)
  draftTimers.set(id, { t: setTimeout(() => void pushDraft(db, id, onNumber), 1500), onNumber })
}
function flushDraftPush(db: LocalDb, id: string) {
  const prev = draftTimers.get(id)
  if (!prev) return
  clearTimeout(prev.t)
  void pushDraft(db, id)
}

export function OrderView({ initial, onBack, compact }: { initial: Order; onBack: (notice?: string) => void; compact: boolean }) {
  const { db, session } = useRuntime()
  const menu = useMenu()
  const tables = useTables()
  const active = useActiveOrders() ?? NO_ORDERS
  const [order, setOrder] = useState<Order>(initial)
  const { online } = useSyncState()
  const handoffs = useDeliveryHandoffs(order.type === 'delivery')
  const handoff = handoffs?.find((row) => row.order_id === order.id)
  const handoffQueued = useLiveQuery(
    () => order.type === 'delivery' ? db.outbox.where('entityId').equals(order.id).filter((row) => row.payload.deliveryHandoff === true).first() : undefined,
    [db, order.id, order.type],
  )
  const [sendingHandoff, setSendingHandoff] = useState(false)
  const [handoffError, setHandoffError] = useState<string | null>(null)
  const pendingMerge = useLiveQuery(() => hasPendingMerge(db, order.id), [db, order.id], false)
  const [cat, setCat] = useState<string | null>(null)
  const [q, setQ] = useState('')
  const [paying, setPaying] = useState(false)
  const [lineIdx, setLineIdx] = useState<number | null>(null)
  // Анимации чека: новые строки проявляются только после первого рендера (не при открытии стола),
  // удаляемая строка схлопывается 180 мс, потом реально удаляется.
  const [leaving, setLeaving] = useState<number | null>(null)
  const [pending, setPending] = useState<Pending>(null)
  const [dialog, setDialog] = useState<'cancel' | 'new' | 'transfer' | 'reopen' | null>(null)
  const [moreOpen, setMoreOpen] = useState(false)
  const [sheet, setSheet] = useState(false)
  const [sending, setSending] = useState(false)
  const sendingRef = useRef(false)
  // Последнее добавленное блюдо подсвечивается на карточке.
  const [pulse, setPulse] = useState<{ id: string; n: number } | null>(null)
  const now = useNow(30000)
  const lineList = useRef<HTMLUListElement>(null)
  const productGrid = useRef<HTMLDivElement>(null)
  const locked = order.paymentStatus === 'paid' || order.status === 'cancelled'
  const wItem = pending?.kind === 'weight' ? pending.item : null
  const wPpk = wItem ? pricePerKgOf(wItem) : 0
  const wOpts: ProductOptions = wItem ? optionsOf(wItem) : {}
  const wBase = wItem ? wItem.nameRu.replace(/\s*кг$/i, '') : ''
  const tableLabel = tables.find((t) => t.id === order.tableId)?.label


  const itemCount = order.items.length
  useEffect(() => {
    const list = lineList.current
    if (list && itemCount) list.scrollTop = list.scrollHeight
  }, [itemCount, sheet])

  const orderRef = useRef(order)
  useEffect(() => { orderRef.current = order }, [order])
  const update = (o: Order) => {
    if (sending) return
    // позиции изменились после выданного счёта — отметка «Счёт выдан» снимается (на сервере тоже, precheckAt: null)
    if (o.precheckAt && o.items !== order.items) o = { ...o, precheckAt: null }
    setOrder(o)
    if (o.items.length > 0 || o.number) { void saveDraftLocal(db, o).then(() => scheduleDraftPush(db, o.id, (n) => setOrder((p) => (p.id === o.id && !p.number ? { ...p, number: n } : p)))) }
  }
  // Мультиустройство: правки чека уходят на сервер через 1.5 с (раньше — только при «На кухню»/оплате,
  // и другие телефоны не видели занятый стол/новые позиции). Явные действия (кухня, оплата) сохраняют сразу.
  const orderId = order.id
  useEffect(() => () => flushDraftPush(db, orderId), [db, orderId])
  const mergeSeen = useRef(false)
  useEffect(() => {
    if (pendingMerge) { mergeSeen.current = true; return }
    if (!mergeSeen.current) return
    mergeSeen.current = false
    void db.orders.get(orderId).then((saved) => {
      if (saved) setOrder(saved)
      else onBack()
    })
  }, [db, orderId, pendingMerge, onBack])
  const flash = (m: string) => toast(m, 'info')
  const add = (it: Parameters<typeof addItem>[1]) => {
    update(withTotals(order, addItem(order.items, it)))
    setPulse((p) => ({ id: it.id, n: (p?.n ?? 0) + 1 }))
  }

  const needle = q.trim().toLowerCase()
  const top = useMemo(() => daySales(active, dayOf(new Date(now).toISOString())).top, [active, now])
  const hitById = useMemo(() => new Map(top.map((t) => [t.id, t.qty])), [top])
  const items = useMemo(() => (menu?.items ?? []).filter((i) => (needle ? i.nameRu.toLowerCase().includes(needle) : !cat || i.categoryId === cat)), [menu, cat, needle])
  const productGroups = useMemo(() => {
    if (needle || cat || !menu) return [{ id: '', title: '', items }]
    const titles = new Map(menu.categories.map((c) => [c.id, c.titleRu]))
    const byId = new Map(items.filter((item) => item.available).map((item) => [item.id, item]))
    const frequent = top.slice(0, 5).flatMap(({ id }) => byId.get(id) ?? []).slice(0, 3)
    const frequentIds = new Set(frequent.map((item) => item.id))
    const groups = new Map<string, MenuItemRow[]>()
    for (const item of items) {
      if (frequentIds.has(item.id)) continue
      const key = item.categoryId && titles.has(item.categoryId) ? item.categoryId : ''
      const group = groups.get(key) ?? []
      group.push(item)
      groups.set(key, group)
    }
    const ordered = [...menu.categories.map((c) => c.id), ''].flatMap((id) => groups.has(id)
      ? [{ id, title: titles.get(id) ?? 'Без категории', items: groups.get(id)! }] : [])
    return frequent.length ? [{ id: 'frequent-sales', title: 'Часто заказывают сегодня', items: frequent }, ...ordered] : ordered
  }, [cat, items, menu, needle, top])
  useEffect(() => { if (productGrid.current) productGrid.current.scrollTop = 0 }, [cat, needle])
  const qtyById = useMemo(() => {
    const m = new Map<string, number>()
    for (const l of order.items) m.set(l.id, (m.get(l.id) ?? 0) + (l.weightKg ? 1 : l.qty))
    return m
  }, [order.items])

  /** Нажатие на карточку: тип товара определяет, нужен ли диалог. Обычная позиция — сразу в чек. */
  const onProduct = (m: MenuItemRow) => {
    if (locked || sending) return
    const k = kindOf(m)
    if (k === 'weighted') return setPending({ kind: 'weight', item: m })
    if (k === 'side_mix') return setPending({ kind: 'portion', item: m })
    if (k === 'with_side') return setPending({ kind: 'garnish', item: m })
    if (hasOptions(m)) return setPending({ kind: 'options', item: m })
    add({ id: m.id, name: m.nameRu, price: m.price, category: m.categoryId ?? undefined, isKitchen: m.isKitchen ?? undefined })
  }

  /** Новое блюдо из заказа: (по желанию) сохраняем в меню и сразу добавляем как обычное нажатие на карточку. */
  const onQuick = async (p: QuickProduct) => {
    setDialog(null)
    const weighted = p.kind === 'weighted'
    const row = {
      id: `custom-${uuidv4().slice(0, 8)}`, nameRu: p.name, categoryId: p.categoryId, price: p.price, kind: p.kind, unit: weighted ? 'kg' : 'portion',
      pricePerKg: weighted ? p.price : null, isKitchen: p.isKitchen, available: true, imageUrl: null, weight: null, options: null,
    }
    const item: MenuItemRow = p.saveToMenu ? await saveMenuItem(db, row, p.categoryTitle, null) : { ...row, isDeleted: false, needsReview: false, sortOrder: 0 }
    if (p.saveToMenu) { setQ(''); setCat(p.categoryId) }
    onProduct(item)
    if (p.saveToMenu) flash(`«${p.name}» сохранено в меню`)
  }
  const catList = (menu?.categories ?? []).map((c) => ({ id: c.id, title: c.titleRu }))

  const toKitchen = async () => {
    if (sendingRef.current) return
    sendingRef.current = true
    setSending(true)
    try {
      const saved = await sendToKitchen(db, order)
      setOrder(saved)
      printJob({ kind: 'kitchen', order: saved, tableLabel })
      setTimeout(() => onBack(`Заказ №${saved.number} сохранён для кухни`), 400)
    } catch {
      sendingRef.current = false
      setSending(false)
      toast('Не удалось сохранить заказ для кухни. Проверьте заказ и повторите.', 'warn')
    }
  }
  const handToTill = async () => {
    if (sendingHandoff || handoffQueued || handoff) return
    if (!orderAmountAllowed(order, order.cashReceived)) {
      setHandoffError(ORDER_AMOUNT_ERROR)
      return
    }
    const phone = (order.customerPhone ?? '').replace(/\D/g, '')
    if (!order.items.length || !order.deliveryAddress?.trim() || phone.length < 7 || phone.length > 15) {
      setHandoffError('Добавьте блюдо, адрес и телефон из 7–15 цифр.')
      return
    }
    setHandoffError(null)
    setSendingHandoff(true)
    try {
      const draft = draftTimers.get(order.id)
      if (draft) clearTimeout(draft.t)
      draftTimers.delete(order.id)
      setOrder(await saveOrder(db, order, { deliveryHandoff: true }))
    } catch {
      setHandoffError('Не удалось записать доставку. Откройте заказ заново и повторите.')
    } finally {
      setSendingHandoff(false)
    }
  }
  const precheck = async () => {
    const saved = await markPrecheck(db, order)
    setOrder(saved)
    printJob({ kind: 'precheck', order: saved, tableLabel })
    flash('Счёт напечатан')
  }
  const onPaid = async (m: PaymentMethod, cash: number | null, print: { receipt: boolean; kitchen: boolean }, sendKitchen: boolean) => {
    // возобновлённый: «получено» — это доплата; в заказ пишем полную сумму (ранее принятое + сейчас), сдача не меняется
    const saved = await pay(db, order, m, cash === null ? null : cash + prepaidOf(order), sendKitchen)
    setPaying(false)
    setOrder(saved)
    // печать — только то, что выбрал кассир: по умолчанию чек гостю; бегунок на кухню — если включён
    if (print.receipt) printJob({ kind: 'receipt', order: saved, tableLabel })
    if (print.kitchen && saved.items.some((i) => i.isKitchen)) printJob({ kind: 'kitchen', order: saved, tableLabel })
    const where = saved.type === 'dine_in' ? ` · ${tableLabel ?? `Стол ${saved.tableId}`} свободен` : ''
    const sent = sendKitchen && saved.status === 'sent' ? ' · сохранён для кухни' : ''
    setTimeout(() => onBack(`Заказ №${saved.number} оплачен и закрыт${where}${sent}`), print.receipt || print.kitchen ? 800 : 300)
  }
  const transfer = async (tableId: string) => {
    const moved = { ...order, tableId }
    setDialog(null)
    if (order.number) setOrder(await saveOrder(db, moved))
    else update(moved)
    flash(`Счёт перенесён: ${tables.find((t) => t.id === tableId)?.label ?? tableId}`)
  }
  const busyTables = new Set(active.filter((o) => o.type === 'dine_in' && o.tableId && o.id !== order.id && isActive(o)).map((o) => o.tableId as string))
  const title = order.type === 'dine_in' ? tableLabel ?? `Стол ${order.tableId}` : TYPE_LABEL[order.type]

  const editLine = lineIdx !== null && !locked ? order.items[lineIdx] : undefined
  const editor = editLine && lineIdx !== null && (
    <LinePanel key={lineIdx} line={editLine} onClose={() => setLineIdx(null)}
      onChange={(l) => update(withTotals(order, updateLine(order.items, lineIdx, l)))}
      onRemove={() => {
        const idx = lineIdx
        setLineIdx(null)
        const reduce = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
        if (reduce) { update(withTotals(order, setQty(order.items, idx, 0))); return }
        setLeaving(idx)
        setTimeout(() => { setLeaving(null); const o = orderRef.current; update(withTotals(o, setQty(o.items, idx, 0))) }, 180)
      }} />
  )

  const due = amountDue(order)
  const invalidAmount = !orderAmountAllowed(order, order.cashReceived)
  const prepaid = prepaidOf(order)
  const hasKitchen = order.items.some((i) => i.isKitchen)
  const kitchenFirst = order.type === 'dine_in' && hasKitchen && order.status === 'open'
  const canReopen = isClosed(order) && !!order.number && session?.staff.role !== 'kitchen'
  if (pendingMerge) return (
    <div className="page grid gap-3">
      <p className="banner banner-warn" role="status">Объединение счетов синхронизируется. Заказ обновится после ответа сервера.</p>
      <button className="btn justify-self-start" onClick={() => onBack()}>К столам</button>
    </div>
  )
  const ticket = (
    <aside className="ticket panel flex flex-col relative" aria-label="Текущий заказ" data-compact={compact || undefined} aria-busy={sending}>
      <div className="ticket-head flex items-center justify-between gap-2">
        {compact && <button className="btn" onClick={() => setSheet(false)} aria-label="К меню"><ArrowLeft size={18} /></button>}
        <div className="flex-1 min-w-0">
          <h2 className="ticket-title truncate">{compact ? title : 'Заказ'}{order.number && <span className="muted"> №{order.number}</span>}</h2>
          <div className="ticket-chips">
            {isClosed(order) ? <span className="tchip" data-state="paid"><CheckCircle2 size={14} aria-hidden />Оплачен{order.paymentMethod ? ` · ${PAYMENT_LABEL[order.paymentMethod]}` : ''}</span>
              : order.status !== 'open' ? <span className="tchip" data-state={order.status === 'cancelled' ? 'busy' : 'billed'}><ChefHat size={14} aria-hidden />{displayStatus(order)}</span>
              : hasKitchen && <span className="tchip" data-state="busy"><ChefHat size={14} aria-hidden />Ожидает отправки</span>}
            {order.precheckAt && !locked && <span className="tchip" data-state="billed"><ReceiptText size={14} aria-hidden />Счёт выдан</span>}
            {order.number && !locked && (() => { const m = Math.max(0, Math.floor((now - Date.parse(order.createdAt)) / 60000)); return <span className="tmini" data-tone={timerTone(m)}><Clock3 size={14} aria-hidden />{durationLabel(m)}</span> })()}
            {order.items.length > 0 && <span key={cartCount(order.items)} className="tmini tmini-count" aria-label={`В заказе ${cartCount(order.items)} шт`}><ShoppingBasket size={14} aria-hidden />{cartCount(order.items)} шт</span>}
          </div>
        </div>
        {!locked && (
          <button className="btn btn-ghost btn-icon" disabled={sending} aria-label="Действия с заказом" aria-expanded={moreOpen} onClick={() => setMoreOpen(!moreOpen)}><MoreHorizontal size={22} /></button>
        )}
        {moreOpen && (
          <div className="panel menu-pop" role="menu" aria-label="Действия с заказом" onClick={() => setMoreOpen(false)}>
            {order.type === 'dine_in' && <button role="menuitem" onClick={() => setDialog('transfer')}><ArrowRightLeft size={18} />Перенести на другой стол</button>}
            <button role="menuitem" onClick={() => setDialog('new')}><Plus size={18} />Своя позиция</button>
            {order.paymentStatus === 'unpaid' && (order.number || order.items.length > 0) && <button role="menuitem" className="danger" onClick={() => setDialog('cancel')}><Ban size={18} />{order.number ? 'Отменить заказ…' : 'Очистить заказ'}</button>}
          </div>
        )}
      </div>
      {order.type === 'delivery' && <div className="delivery-contact">
        {locked ? <p>{[order.deliveryAddress, order.customerPhone].filter(Boolean).join(' · ') || 'Контакты не указаны'}</p> : <>
          <label className="field-label">Адрес<input className="input" autoComplete="off" value={order.deliveryAddress ?? ''} onChange={(e) => update({ ...order, deliveryAddress: e.target.value })} /></label>
          <label className="field-label">Телефон<input className="input" type="tel" autoComplete="off" value={order.customerPhone ?? ''} onChange={(e) => update({ ...order, customerPhone: e.target.value })} /></label>
          <label className="field-label">Доставка, сум<input className="input" inputMode="numeric" value={order.deliveryFee || ''}
            onChange={(e) => update(withTotals(order, order.items, order.discountPercent, 0, Number(e.target.value.replace(/\D/g, '')) || 0))} /></label>
        </>}
      </div>}
      <LineList ref={lineList} className="ticket-list flex-1 overflow-auto px-2" aria-label="Позиции заказа">
        {order.items.length === 0 && (
          <li className="ticket-empty">
            <span className="empty-ico"><ShoppingBasket size={24} aria-hidden /></span>
            <b>Заказ пока пуст</b>
            {!locked && <span className="muted">Выберите блюдо в меню, чтобы добавить его в заказ.</span>}
          </li>
        )}
        {order.items.map((it, idx) => {
          const sub = it.weightKg ? `${gramsOf(it)} г` : null
          const changed = isPriceOverridden(it)
          const note = shortNote(it.name, it.notes, !!it.garnishMix?.length)
          return (
            <li key={idx} className={`line${leaving === idx ? ' is-leaving' : ''}`}>
              <div className="line-row">
                <button className="line-main" disabled={locked || sending} aria-current={lineIdx === idx} onClick={() => setLineIdx(lineIdx === idx ? null : idx)} aria-label={`Изменить: ${it.name}`}>
                  <span className="min-w-0">
                    <span className="line-name">
                      {it.qty > 1 && !it.weightKg && (locked || compact) && <span className="line-qty">{it.qty}×</span>}{baseName(it)}
                    </span>
                    {(sub || changed) && <span className="line-sub">{[sub, changed ? 'своя цена' : null].filter(Boolean).join(' · ')}</span>}
                    {note && <span className="line-note">{note}</span>}
                  </span>
                  <span className="line-price">{formatUZS(lineTotal(it))}</span>
                </button>
                {!locked && !compact && !it.weightKg && (
                  <span className="stepper" role="group" aria-label={`Количество: ${baseName(it)}`}>
                    <button type="button" disabled={sending} onClick={() => update(withTotals(order, setQty(order.items, idx, it.qty - 1)))} aria-label={`Меньше: ${baseName(it)}`}><Minus size={18} /></button>
                    <output aria-live="polite">{it.qty}</output>
                    <button type="button" disabled={sending} onClick={() => update(withTotals(order, setQty(order.items, idx, it.qty + 1)))} aria-label={`Больше: ${baseName(it)}`}><Plus size={18} /></button>
                  </span>
                )}
              </div>
            </li>
          )
        })}
      </LineList>
      {order.notes && <div className="ticket-notes"><StickyNote size={16} aria-hidden /><span>{order.notes}</span></div>}
      <div className="ticket-foot grid gap-2">
        {order.discountAmount > 0 && <div className="flex justify-between muted"><span>Скидка {order.discountPercent ? `${order.discountPercent}%` : ''}</span><span>−{formatUZS(order.discountAmount)}</span></div>}
        {order.deliveryFee > 0 && <div className="flex justify-between muted"><span>Доставка</span><span>{formatUZS(order.deliveryFee)}</span></div>}
        <div className="ticket-foot-total">
          <span className="text-lg font-semibold">Итого</span>
          <span key={order.total} className="ticket-total-wrap"><Money v={order.total} className="ticket-total" /></span>
        </div>
        {prepaid > 0 && !locked && <div className="flex justify-between text-sm"><span className="muted">Ранее оплачено</span><span>{formatUZS(prepaid)} · {due >= 0 ? `к доплате ${formatUZS(due)}` : `вернуть ${formatUZS(-due)}`}</span></div>}
        {order.number && order.items.length > 0 && <OrderAuthorship order={order} />}
        {handoffs && order.type === 'delivery' && (
          <section className="delivery-handoff" aria-label="Передача на кассу">
            {handoffError && <p role="alert" className="field-error">{handoffError}</p>}
            {handoff?.cancelled ? <p role="status">Доставка отменена.</p> : handoff?.accepted_at ? (
              <p role="status" className="banner banner-success"><CheckCircle2 size={18} aria-hidden />
                {handoff.accepted_by} принял доставку в {deliveryClock.format(new Date(handoff.accepted_at))}.
              </p>
            ) : handoff ? (
              <p role="status" className="banner banner-warn">
                {handoff.sent_from_here && now - Date.parse(handoff.sent_at) >= 90_000
                  ? 'Касса ещё не приняла доставку. Свяжитесь с кассиром.'
                  : 'Доставка на сервере. Касса ещё не приняла её.'}
              </p>
            ) : handoffQueued ? (
              <p role="status" className="banner banner-warn">{handoffQueued.blocked
                ? 'Доставка требует проверки. Откройте «Обмен с сервером» в настройках.'
                : online ? 'Записано на этом устройстве. Передаём на кассу…' : 'Записано на этом устройстве. Уйдёт на кассу при появлении связи.'}</p>
            ) : !locked && <button className="btn btn-lg" disabled={sending || sendingHandoff || !order.items.length} onClick={() => void handToTill()}>
              <Truck size={20} aria-hidden />{sendingHandoff ? 'Сохраняем…' : 'Передать на кассу'}
            </button>}
          </section>
        )}
        {!locked ? (
          <>
            {invalidAmount && <p role="alert" className="banner banner-danger">{ORDER_AMOUNT_ERROR} Черновик доступен для исправления.</p>}
            <div className="ticket-actions" data-kitchen-first={kitchenFirst || undefined}>
              {hasKitchen && (
                <button className={`btn btn-lg${kitchenFirst ? ' btn-primary' : ''}`} disabled={sending || invalidAmount} onClick={toKitchen}>
                  <ChefHat size={20} aria-hidden />{sending ? 'Отправляем…' : order.status === 'open' ? 'Отправить на кухню' : 'Повторить отправку'}
                </button>
              )}
              <button className={`btn btn-lg${kitchenFirst ? '' : ' btn-primary'}`} disabled={!order.items.length || sending || invalidAmount} onClick={() => setPaying(true)}>
                <Wallet size={20} aria-hidden /><span>Оплатить</span><span className="sr-only">{formatUZS(prepaid ? Math.max(0, due) : order.total)} сум</span>
              </button>
              <button className="btn btn-ghost ticket-precheck" disabled={!order.items.length || sending || invalidAmount} onClick={precheck}><Printer size={18} aria-hidden />Распечатать счёт</button>
            </div>
          </>
        ) : (
          <>
            {isClosed(order) && <div className="banner banner-success" role="status"><CheckCircle2 size={18} aria-hidden />Заказ закрыт и оплачен</div>}
            <div className={`grid gap-2 ${canReopen ? 'grid-cols-2' : ''}`}>
              <button className="btn btn-lg" onClick={() => printJob({ kind: 'receipt', order, tableLabel })}><Printer size={20} />Печать чека</button>
              {canReopen && <button className="btn btn-lg" onClick={() => setDialog('reopen')}><RotateCcw size={20} />Возобновить</button>}
            </div>
          </>
        )}
      </div>
    </aside>
  )

  return (
    <div className="order-workspace" data-compact={compact || undefined}>
      {(!compact || !sheet) && (
        <section className="order-catalog" aria-label="Меню заказа" inert={sending}>
          <div className="order-toolbar">
            <button className="btn order-back" onClick={() => onBack()} aria-label="Столы" title="К столам"><ArrowLeft size={18} aria-hidden />Столы</button>
            <h1>{title}</h1>
            {!locked && <button className="btn btn-ghost order-quick" onClick={() => setDialog('new')} aria-label="Новое блюдо"><Plus size={19} aria-hidden /><span>Своя позиция</span></button>}
          </div>
          <div className="order-search">
            <Search size={18} aria-hidden />
            <input className="input" placeholder="Поиск блюда" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Поиск блюда" />
            {q && <button className="btn btn-ghost btn-icon" onClick={() => setQ('')} aria-label="Очистить поиск"><X size={18} aria-hidden /></button>}
          </div>
          {!needle && (
            <div className="order-categories" role="tablist" aria-label="Категории">
              <button type="button" role="tab" aria-selected={cat === null} className="order-category" onClick={() => setCat(null)}>
                <LayoutGrid size={20} aria-hidden /><span>Все блюда</span>
              </button>
              {menu?.categories.map((c) => {
                const Icon = CATEGORY_ICONS[c.id] ?? LayoutGrid
                return (
                  <button key={c.id} type="button" role="tab" aria-selected={cat === c.id} className="order-category" onClick={() => setCat(c.id)}>
                    <Icon size={20} aria-hidden /><span>{c.titleRu}</span>
                  </button>
                )
              })}
            </div>
          )}
          {needle && <h2 className="order-catalog-heading">Результаты поиска <span className="muted">{items.length}</span></h2>}
          <div ref={productGrid} className="pgrid grid gap-3 overflow-auto content-start flex-1">
            {productGroups.flatMap((group) => [
              group.title && <h2 className="order-catalog-heading" key={`heading-${group.id}`}>{group.title}</h2>,
              ...group.items.map((m) => <ProductCard key={m.id} item={m} qty={qtyById.get(m.id) ?? 0} locked={locked || sending} onAdd={() => onProduct(m)} hit={hitById.get(m.id)} pulse={pulse?.id === m.id ? pulse.n : undefined} />),
            ])}
            {items.length === 0 && menu && <p className="order-empty-results muted">{needle ? 'Ничего не найдено. Попробуйте другое название.' : 'В этой категории пока нет блюд.'}</p>}
          </div>
          {compact && (
            <button className="btn btn-xl btn-primary" onClick={() => setSheet(true)} disabled={!order.items.length && !order.number}>
              <span>Заказ · {cartCount(order.items)} поз.</span><span className="btn-xl-sum">{formatUZS(order.total)} сум</span>
            </button>
          )}
        </section>
      )}
      {(!compact || sheet) && ticket}

      {paying && (
        <PaymentDialog order={order} prepaid={prepaid} onClose={() => setPaying(false)} onPaid={onPaid}
          onDiscount={(p) => update(withTotals(order, order.items, p))} />
      )}
      {editLine && <Modal title="Позиция" onClose={() => setLineIdx(null)}>{editor}</Modal>}
      {wItem && (
        <WeightAdd name={wBase} pricePerKg={wPpk} opts={wOpts}
          presets={preferredWeights(active, wItem.id, now - 3 * 86400_000)} onClose={() => setPending(null)} onAdd={(r) => {
          const v = r.variant ? ` ${r.variant}` : ''
          const extrasNote = r.note.split(' · ').filter((x) => x && x !== r.variant).join(' · ')
          add({ id: wItem.id, name: `${wBase}${v} ${r.grams} г`, price: r.price, originalPrice: r.price, weightKg: r.grams / 1000, weightEntry: r.weightEntry,
            pricePerKg: wPpk, listPricePerKg: wPpk, category: wItem.categoryId ?? undefined, isKitchen: wItem.isKitchen ?? true, notes: extrasNote || undefined })
          setPending(null)
        }} />
      )}
      {pending?.kind === 'options' && (
        <OptionsDialog name={pending.item.nameRu} price={pending.item.price} opts={optionsOf(pending.item)} onClose={() => setPending(null)} onAdd={(note, priced) => {
          const m = pending.item
          add({ id: m.id, name: priced ? `${m.nameRu} (${priced.label})` : m.nameRu, price: priced ? pricedVariantPrice(m.price, priced) : m.price,
            pricedVariantId: priced?.id, category: m.categoryId ?? undefined, isKitchen: m.isKitchen ?? undefined, notes: note || undefined })
          setPending(null)
        }} />
      )}
      {(pending?.kind === 'garnish' || pending?.kind === 'portion') && (() => {
        const g = pending.item
        const priceOf = (s: PortionSize) => menu?.items.find((x) => x.id === `side-portion-${s}`)?.price ?? (s === 'full' ? 35000 : 23000)
        const portion = pending.kind === 'portion'
        return (
          <GarnishDialog kind={portion ? 'portion' : 'dish'} title={portion ? 'Гарнир — смесь' : `${g.nameRu} — гарнир`}
            prices={portion ? { half: priceOf('half'), full: priceOf('full') } : undefined}
            initialSize={portion ? portionOf(g) : undefined}
            onClose={() => setPending(null)}
            onPick={(res) => {
              if (portion) {
                const size = res.size ?? 'half'
                add({ id: `side-portion-${size}`, name: `Гарнир (${PORTION[size].label}): ${res.label}`, price: priceOf(size), category: 'sides', isKitchen: true, notes: res.note, garnishMix: res.mix ?? undefined })
              } else {
                add({ id: g.id, name: g.nameRu, price: g.price, category: g.categoryId ?? undefined, isKitchen: g.isKitchen ?? undefined, notes: res.note, garnishMix: res.mix ?? undefined })
              }
              setPending(null)
            }} />
        )
      })()}
      {dialog === 'new' && (
        <QuickProductDialog cats={catList} defaultCat={cat} canSave existing={menu?.items ?? []} onClose={() => setDialog(null)} onDone={(p) => void onQuick(p)} />
      )}
      {dialog === 'transfer' && order.tableId && (
        <TransferDialog from={order.tableId} tables={tables} busy={busyTables} onClose={() => setDialog(null)} onPick={transfer} />
      )}
      {dialog === 'cancel' && (
        <CancelOrderDialog order={order} onClose={() => setDialog(null)} onDone={() => { setDialog(null); onBack(order.number ? `Заказ №${order.number} отменён` : undefined) }} />
      )}
      {dialog === 'reopen' && (
        <ReopenOrderDialog order={order} onClose={() => setDialog(null)} onReopened={(o) => { setDialog(null); setOrder(o); flash('Заказ возобновлён — можно менять позиции') }} onDiscarded={() => { setDialog(null); onBack(`Заказ №${order.number} удалён`) }} />
      )}
    </div>
  )
}

/** Список строк чека: новые строки проявляются (180 мс), но не при открытии стола/шторки — data-ready ставится после первого кадра. */
function LineList({ children, ...rest }: React.ComponentProps<'ul'>) {
  const [ready, setReady] = useState(false)
  useEffect(() => { const t = requestAnimationFrame(() => setReady(true)); return () => cancelAnimationFrame(t) }, [])
  return <ul {...rest} data-ready={ready || undefined}>{children}</ul>
}

/** Кто и с какого устройства создал / последним изменил заказ (с сервера, миграция 0015). */
function OrderAuthorship({ order }: { order: Order }) {
  const who = (name?: string | null, dev?: string | null) => [name, dev && dev !== name ? dev : null].filter(Boolean).join(' · ')
  const created = who(order.createdByName ?? order.cashierName, order.createdDeviceLabel)
  const edited = who(order.lastEditedByName, order.lastEditedDeviceLabel)
  const t = order.lastEditedAt ? new Date(order.lastEditedAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Tashkent' }) : ''
  if (!created && !edited) return null
  return (
    <div className="order-authorship muted text-sm" aria-label="Кто работал с заказом">
      {created && <div>Создал: {created}</div>}
      {edited && edited !== created && <div>Изменил: {edited}{t && ` в ${t}`}</div>}
      {edited && edited === created && t && <div>Последнее изменение в {t}</div>}
    </div>
  )
}
