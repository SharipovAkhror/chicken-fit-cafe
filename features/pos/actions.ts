/** Операции кассы: сначала локально (IndexedDB), затем в outbox. Работают без сети. */
import { uuidv4 } from '@/domain/ids'
import { computeTotals, mergeCarts, orderAmountAllowed, ORDER_AMOUNT_ERROR, type CartItem } from '@/domain/cart'
import { isActive, operationalShiftCutoff, prepaidOf, requiredPaymentMethod, statusAfterPayment, type Order, type OrderStatus, type OrderType, type PaymentMethod, type Shift } from '@/domain/order'
import type { LocalDb, MenuItemRow } from '@/data/local-db'
import { readKitchenTickets, writeKitchenTickets } from '@/data/kitchen'
import { catalogDraftExpired, enqueue, hasPendingMerge, mutationEntityIds } from '@/data/outbox'
import { orderToPayload, shiftToPayload } from '@/data/mappers'
import { getShiftAlias, resolveShiftId } from '@/data/shift-aliases'
import { getEngine } from '@/features/app/runtime'

export function newOrder(p: { type: OrderType; tableId?: string | null; cashierName: string; shiftId?: string | null; deviceId: string }): Order {
  const now = new Date().toISOString()
  return {
    id: uuidv4(), number: '', type: p.type, tableId: p.tableId ?? null, items: [], subtotal: 0, discountPercent: 0,
    discountAmount: 0, deliveryFee: 0, total: 0, status: 'open', paymentStatus: 'unpaid', paymentMethod: null,
    shiftId: p.shiftId ?? null, cashierName: p.cashierName, deviceId: p.deviceId, createdAt: now, updatedAt: now, source: 'pos',
  }
}

/** Номер заказа: порядковый за бизнес-день на этом устройстве (D-номер устройства не нужен — 1 касса). */
export async function nextOrderNumber(db: LocalDb): Promise<string> {
  const day = new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10)
  const key = `orderSeq:${day}`
  const seq = ((await db.kv.get(key))?.value as number | undefined) ?? 0
  // несколько телефонов: продолжаем с максимального номера за сегодня среди всех заказов (в т.ч. с других устройств)
  const since = new Date(Date.parse(`${day}T00:00:00+05:00`)).toISOString()
  const today = await db.orders.where('createdAt').aboveOrEqual(since).toArray()
  const cur = Math.max(seq, ...today.map((o) => Number(o.number) || 0).filter((n) => n < 100000))
  await db.kv.put({ key, value: cur + 1 })
  return String(cur + 1).padStart(3, '0')
}

export function withTotals(o: Order, items: CartItem[], discountPercent = o.discountPercent, customDiscount = 0, deliveryFee = o.deliveryFee): Order {
  const t = computeTotals(items, discountPercent, customDiscount, deliveryFee)
  return { ...o, items, discountPercent, ...t }
}

async function stageOrder(db: LocalDb, o: Order, extra: Record<string, unknown> = {}): Promise<Order> {
  if (!orderAmountAllowed(o, o.cashReceived)) throw new Error(ORDER_AMOUNT_ERROR)
  const stored = await db.orders.get(o.id)
  if (await hasPendingMerge(db, o.id)) throw new Error('Дождитесь синхронизации объединения столов.')
  if (stored && (!isActive(stored) || (stored.reopenedAt ?? null) !== (o.reopenedAt ?? null))) {
    throw new Error('Заказ уже изменён. Откройте его заново.')
  }
  const shiftId = o.shiftId ? await resolveShiftId(db, o.shiftId) : o.shiftId
  const next: Order = { ...o, shiftId, number: stored?.number || o.number || (await nextOrderNumber(db)), updatedAt: new Date().toISOString(), dirty: false, serverVersion: undefined }
  await db.orders.put(next)
  const payload = orderToPayload(next, extra)
  const paymentShiftId = next.paymentStatus === 'paid' && next.shiftId !== payload.shiftId ? next.shiftId ?? undefined : undefined
  await enqueue(db, 'order.upsert', next.id, payload, undefined, undefined, paymentShiftId)
  return next
}

export async function saveOrder(db: LocalDb, o: Order, extra: Record<string, unknown> = {}): Promise<Order> {
  const next = await db.transaction('rw', db.orders, db.outbox, db.kv, async () => stageOrder(db, o, extra))
  getEngine().kick()
  return next
}

export async function pushOrderDraft(db: LocalDb, id: string): Promise<Order | undefined> {
  const next = await db.transaction('rw', db.orders, db.outbox, db.kv, async () => {
    const draft = await db.orders.get(id)
    if (!draft?.dirty || !isActive(draft) || (!draft.items.length && !draft.number)) return
    if (!orderAmountAllowed(draft, draft.cashReceived)) return
    if (await hasPendingMerge(db, id)) return
    return stageOrder(db, draft)
  })
  if (next) getEngine().kick()
  return next
}

export async function sendToKitchen(db: LocalDb, o: Order): Promise<Order> {
  const resend = o.status !== 'open'
  return saveOrder(db, { ...o, status: 'sent', kitchenSentAt: new Date().toISOString() }, resend ? { resend: true } : {})
}

function coversPayment(shift: Shift, paidAt: number): boolean {
  return shift.status === 'open' && Date.parse(shift.openedAt) <= paidAt &&
    (shift.source !== 'pos' || paidAt < operationalShiftCutoff(shift.openedAt))
}

/** Оплата освобождает стол. По выбору кассира она также отправляет новый заказ на кухонный экран. */
export async function pay(db: LocalDb, o: Order, method: PaymentMethod, cashReceived: number | null, sendKitchen = false): Promise<Order> {
  const next = await db.transaction('rw', db.orders, db.outbox, db.kv, db.shifts, async () => {
    const stored = await db.orders.get(o.id)
    if (!isActive(o) || (stored && (!isActive(stored) || (stored.reopenedAt ?? null) !== (o.reopenedAt ?? null)))) {
      throw new Error('Заказ уже изменён. Откройте его заново.')
    }
    const current = stored ?? o
    const paymentTime = Date.now()
    const paidAt = new Date(paymentTime).toISOString()
    const originalShiftId = current.shiftId ? await resolveShiftId(db, current.shiftId) : current.shiftId
    const originalShift = originalShiftId ? await db.shifts.get(originalShiftId) : undefined
    let paymentShiftId = originalShiftId
    if (originalShift && !coversPayment(originalShift, paymentTime)) {
      if (prepaidOf(current) > 0) throw new Error('Исходная смена закрыта. Подтвердите возврат и оформите новый заказ.')
      const openShifts = await db.shifts.where('status').equals('open').filter((shift) => shift.source !== 'legacy_rescue' &&
        (shift.source === 'dev_test') === (originalShift.source === 'dev_test') && coversPayment(shift, paymentTime)).toArray()
      const nextShift = openShifts.sort((a, b) => Date.parse(b.openedAt) - Date.parse(a.openedAt) || a.id.localeCompare(b.id))[0]
      if (!nextShift) throw new Error('Кассовая смена закрыта. Дождитесь открытия смены перед оплатой.')
      paymentShiftId = nextShift.id
    }
    const requiredMethod = requiredPaymentMethod(stored ?? o)
    if (requiredMethod && requiredMethod !== method) {
      throw new Error('Используйте способ первой оплаты.')
    }
    const currentStatus = stored?.status ?? o.status
    const status = sendKitchen && currentStatus === 'open' && o.items.some((i) => i.isKitchen)
      ? 'sent' : statusAfterPayment({ ...o, status: currentStatus })
    return stageOrder(db, {
      ...o,
      paymentStatus: 'paid',
      paymentMethod: method,
      paidAt,
      shiftId: paymentShiftId,
      cashReceived: method === 'cash' ? cashReceived : null,
      changeAmount: method === 'cash' && cashReceived ? Math.max(0, cashReceived - o.total) : null,
      status,
      kitchenSentAt: o.kitchenSentAt ?? stored?.kitchenSentAt ?? (status === 'sent' ? new Date().toISOString() : null),
    }, { shiftId: originalShiftId })
  })
  getEngine().kick()
  return next
}

export async function setStatus(db: LocalDb, o: Pick<Order, 'id' | 'paymentStatus' | 'status'>, status: OrderStatus, kitchenStaffId?: string): Promise<boolean> {
  const final = status === 'served' && o.paymentStatus === 'paid' ? 'completed' : status
  const changed = await db.transaction('rw', db.orders, db.outbox, db.kv, async () => {
    if (await hasPendingMerge(db, o.id)) return false
    if (kitchenStaffId) {
      const tickets = await readKitchenTickets(db, kitchenStaffId) ?? []
      if (!tickets.some((ticket) => ticket.id === o.id && ticket.status === o.status)) return false
      await writeKitchenTickets(db, kitchenStaffId, tickets.map((ticket) => ticket.id === o.id ? { ...ticket, status: final } : ticket))
    } else {
      const stored = await db.orders.get(o.id)
      if (!stored || stored.status !== o.status) return false
      await db.orders.update(o.id, { status: final, updatedAt: new Date().toISOString() })
    }
    await enqueue(db, 'order.set_status', o.id, { id: o.id, status: final })
    return true
  })
  if (changed) getEngine().kick()
  return changed
}

/**
 * Отмена заказа (0013): локально + мутация order.cancel — сервер пишет аудит (order_events 'cancelled': кто, сумма, причина).
 * Без PIN (решение владельца); причина необязательна — пустую сервер запишет как «Без причины».
 * Черновик без номера (не уходил на сервер) просто удаляется.
 */
async function stageCancellation(db: LocalDb, o: Order, reason: string): Promise<void> {
  const current = await db.orders.get(o.id) ?? o
  if (await hasPendingMerge(db, o.id)) throw new Error('Дождитесь синхронизации объединения столов.')
  if (current.status === 'cancelled') return
  if (!isActive(current) || (current.reopenedAt ?? null) !== (o.reopenedAt ?? null)) {
    throw new Error('Заказ уже изменён. Откройте его заново.')
  }
  if (prepaidOf(current) > 0 && current.reopenPaidMethod) {
    throw new Error('Подтвердите возврат гостю в открытой смене.')
  }
  if (!current.number) { await db.orders.delete(o.id); return }
  const r = reason.trim().slice(0, 200)
  await db.orders.put({ ...current, status: 'cancelled', notes: [current.notes, `Отмена: ${r || 'Без причины'}`].filter(Boolean).join('\n'), updatedAt: new Date().toISOString(), dirty: false })
  await enqueue(db, 'order.cancel', o.id, { id: o.id, reason: r, reopenedAt: current.reopenedAt ?? null })
}

export async function cancelOrder(db: LocalDb, o: Order, reason: string): Promise<void> {
  await db.transaction('rw', db.orders, db.outbox, () => stageCancellation(db, o, reason))
  getEngine().kick()
}

/**
 * Заказ, который так и не дошёл до сервера (сервер отклоняет — например, абсурдная сумма №062),
 * нельзя ни возобновить, ни отменить онлайн. Удаляем его с этой кассы вместе с очередью отправки.
 * Если сервер всё же знает заказ — следующая синхронизация вернёт его, и сработает обычная отмена.
 */
export async function discardUnsyncedOrder(db: LocalDb, orderId: string): Promise<void> {
  await db.transaction('rw', db.orders, db.outbox, async () => {
    if (await hasPendingMerge(db, orderId)) throw new Error('Дождитесь синхронизации объединения столов.')
    await db.outbox.where('entityId').equals(orderId).delete()
    await db.orders.delete(orderId)
  })
  getEngine().kick()
}

/** Есть ли у заказа неотправленные изменения (значит, сервер мог его ещё не видеть). */
export async function hasUnsynced(db: LocalDb, orderId: string): Promise<boolean> {
  return (await db.outbox.filter((row) => mutationEntityIds(row).includes(orderId)).count()) > 0
}

/** Сервер переносит позиции и закрывает исходный счёт одной транзакцией. */
export async function mergeOrders(db: LocalDb, into: Order, from: Order, fromLabel: string): Promise<Order> {
  const saved = await db.transaction('rw', db.orders, db.outbox, db.kv, async () => {
    let target = await db.orders.get(into.id) ?? into
    let source = await db.orders.get(from.id) ?? from
    if (!isActive(target) || !isActive(source) || target.id === source.id) throw new Error('Один из заказов уже изменился.')
    if (await hasPendingMerge(db, target.id) || await hasPendingMerge(db, source.id)) throw new Error('Дождитесь синхронизации объединения столов.')
    if (target.reopenedAt || source.reopenedAt) throw new Error('Сначала завершите расчёт по возобновлённому заказу.')
    if (!target.number || target.dirty) target = await stageOrder(db, target)
    if (!source.number || source.dirty) source = await stageOrder(db, source)
    const items = mergeCarts(target.items, source.items)
    const updatedAt = new Date().toISOString()
    const next: Order = { ...withTotals(target, items), precheckAt: target.precheckAt ? null : target.precheckAt, updatedAt, dirty: false }
    if (!orderAmountAllowed(next, next.cashReceived)) throw new Error(ORDER_AMOUNT_ERROR)
    const reason = `Объединён со счётом №${next.number} (${fromLabel})`
    await db.orders.put(next)
    await db.orders.put({ ...source, status: 'cancelled', notes: [source.notes, reason].filter(Boolean).join('\n'), updatedAt, dirty: false })
    await enqueue(db, 'order.merge', next.id, orderToPayload(next, {
      sourceId: source.id, reason, sourceItems: source.items, sourceTotal: source.total, sourceTableId: source.tableId ?? null,
      targetItems: target.items, targetTotal: target.total, targetTableId: target.tableId ?? null,
    }))
    return next
  })
  getEngine().kick()
  return saved
}

export async function openShift(db: LocalDb, cashierName: string, initialCash: number, deviceId: string): Promise<Shift> {
  const s: Shift = { id: uuidv4(), cashierName, openedAt: new Date().toISOString(), initialCash, status: 'open', source: 'pos', dirty: true }
  const opened = await db.transaction('rw', db.shifts, db.outbox, async () => {
    const active = await db.shifts.where('status').equals('open').filter((row) => row.source !== 'legacy_rescue').first()
    if (active) return active
    await db.shifts.put(s)
    await enqueue(db, 'shift.upsert', s.id, { ...shiftToPayload(s), deviceId })
    return s
  })
  getEngine().kick()
  return opened
}

export async function closeShift(db: LocalDb, s: Shift, countedCash: number, notes: string): Promise<Shift> {
  const next = await db.transaction('rw', db.shifts, db.outbox, db.kv, async () => {
    const current = await db.shifts.get(s.id) ?? s
    if (current.status === 'closed' && (current.countedCash != null || current.source === 'legacy_rescue')) return current
    const closed: Shift = { ...current, closedAt: current.closedAt ?? new Date().toISOString(), countedCash, status: 'closed', notes, dirty: true }
    // A form opened before sync may still contain the losing ID. Send its count for audit.
    if (!await getShiftAlias(db, current.id)) await db.shifts.put(closed)
    await enqueue(db, 'shift.upsert', current.id, shiftToPayload(closed))
    return closed
  })
  getEngine().kick(50)
  return next
}

/** Черновик (корзина) — только локально, без отправки; pull его не перезапишет (dirty). */
export async function saveDraftLocal(db: LocalDb, o: Order): Promise<void> {
  await db.transaction('rw', db.orders, db.outbox, db.kv, async () => {
    const stored = await db.orders.get(o.id)
    if (stored && (!isActive(stored) || (stored.reopenedAt ?? null) !== (o.reopenedAt ?? null))) return
    if (await hasPendingMerge(db, o.id)) return
    const shiftId = o.shiftId ? await resolveShiftId(db, o.shiftId) : o.shiftId
    await db.orders.put({ ...o, shiftId, number: stored?.number || o.number, updatedAt: new Date().toISOString(), dirty: true })
  })
}

/** «Счёт выдан»: отметка уходит на сервер (orders.precheck_at, 0013) — видна на всех кассах (#12). */
export async function markPrecheck(db: LocalDb, o: Order): Promise<Order> {
  return saveOrder(db, { ...o, precheckAt: new Date().toISOString() })
}

export type MenuItemInput = Omit<MenuItemRow, 'isDeleted' | 'needsReview' | 'sortOrder'>

function menuPayload(row: MenuItemInput, categoryTitle: string, writeImage: boolean) {
  return {
    id: row.id, nameRu: row.nameRu, categoryId: row.categoryId, categoryTitle, price: row.price,
    ...(writeImage ? { imageUrl: row.imageUrl ?? '' } : {}),
    isKitchen: row.isKitchen, available: row.available, kind: row.kind, unit: row.unit, pricePerKg: row.pricePerKg ?? null,
    weight: row.weight ?? null, options: row.options ?? null,
  }
}

/** Создать/изменить блюдо: локально + menu.upsert в outbox (из редактора меню и из заказа). */
export async function saveMenuItem(db: LocalDb, row: MenuItemInput, categoryTitle: string, existing: MenuItemRow | null): Promise<MenuItemRow> {
  const full = await db.transaction('rw', db.menu, db.categories, db.outbox, async () => {
    const current = existing ? await db.menu.get(existing.id) : undefined
    if (existing && (!current || current.isDeleted)) throw new Error('Блюдо уже убрано из меню.')
    const same = await db.menu.where('categoryId').equals(row.categoryId ?? '').toArray()
    const maxSort = Math.max(0, ...same.map((i) => i.sortOrder))
    const next: MenuItemRow = current ? { ...current, ...row } : { ...row, isDeleted: false, needsReview: false, sortOrder: maxSort + 1 }
    await db.menu.put(next)
    if (next.categoryId && !(await db.categories.get(next.categoryId))) {
      await db.categories.put({ id: next.categoryId, titleRu: categoryTitle, sortOrder: 99, isActive: true })
    }
    await enqueue(db, 'menu.upsert', next.id, {
      ...menuPayload(next, categoryTitle, true), ...(current ? {} : { sortOrder: next.sortOrder }),
    })
    return next
  })
  getEngine().kick()
  return full
}

/** Keep the accepted catalog visible while a durable editor draft waits for its own acknowledgement. */
export async function stageMenuItem(db: LocalDb, row: MenuItemInput, categoryTitle: string, existing: MenuItemRow | null): Promise<string> {
  const mutationId = await db.transaction('rw', db.menu, db.outbox, async () => {
    const current = await db.menu.get(row.id)
    if (existing && (!current || current.isDeleted)) throw new Error('Блюдо уже убрано из меню.')
    const queue = (await db.outbox.where('entityId').equals(row.id).toArray()).filter((entry) => entry.kind === 'menu.upsert')
    const pending = queue.find((entry) => entry.catalogDraft)
    const imageChanged = (row.imageUrl ?? '') !== (existing?.imageUrl ?? '')
    const writeImage = imageChanged || (!!pending && 'imageUrl' in pending.payload)
    const payload = menuPayload(row, categoryTitle, writeImage)
    if (pending && catalogDraftExpired(pending.createdAt)) {
      throw new Error('Срок безопасного повтора истёк. Сверьте блюдо с рабочим меню.')
    }
    if (pending && !(pending.blocked && pending.catalogRejected)) {
      const { sortOrder: priorSortOrder, ...prior } = pending.payload
      void priorSortOrder
      if (JSON.stringify(prior) !== JSON.stringify(payload)) {
        throw new Error('Предыдущее сохранение ждёт ответа. Дождитесь синхронизации перед новой правкой.')
      }
      if (pending.blocked) await db.outbox.update(pending.seq!, { blocked: false, attempts: 0, nextAttemptAt: 0, lastError: null })
      return pending.mutationId
    }
    if (queue.some((entry) => entry !== pending)) {
      throw new Error('Другая правка блюда ждёт синхронизации.')
    }
    const sortOrder = current?.sortOrder ?? pending?.catalogDraft?.item.sortOrder
      ?? Math.max(0, ...(await db.menu.where('categoryId').equals(row.categoryId ?? '').toArray()).map((i) => i.sortOrder)) + 1
    const item = { ...row, sortOrder, isDeleted: false, needsReview: false }
    const id = uuidv4()
    if (pending) await db.outbox.delete(pending.seq!)
    await enqueue(db, 'menu.upsert', row.id, { ...payload, ...(current ? {} : { sortOrder }) },
      id, undefined, undefined, { item, categoryTitle })
    return id
  })
  getEngine().kick()
  return mutationId
}

export async function updateMenuItem(db: LocalDb, id: string, patch: Pick<Partial<MenuItemRow>, 'available' | 'isDeleted' | 'needsReview'>): Promise<void> {
  await db.transaction('rw', db.menu, db.outbox, async () => {
    if ((await db.outbox.where('entityId').equals(id).toArray()).some((entry) => entry.catalogDraft)) {
      throw new Error('В меню уже есть черновик этого блюда. Сначала завершите его сохранение.')
    }
    if (!(await db.menu.update(id, patch))) throw new Error('Блюдо не найдено.')
    await enqueue(db, 'menu.upsert', id, { id, ...patch })
  })
  getEngine().kick()
}
