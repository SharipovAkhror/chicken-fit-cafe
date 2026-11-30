/** Строки БД (snake_case из pos_pull) -> локальные типы. */
import type { Order, Shift, ShiftSummary } from '@/domain/order'
import type { CategoryRow, MenuItemRow, TableRow } from './local-db'

type Row = Record<string, any>  
const n = (v: unknown): number => (typeof v === 'number' ? v : Number(v ?? 0) || 0)

export function orderFromRow(r: Row): Order {
  return {
    id: r.id,
    number: r.order_number,
    type: r.order_type,
    tableId: r.table_id ?? r.table_number ?? null,
    customerPhone: r.customer_phone,
    deliveryAddress: r.delivery_address,
    items: Array.isArray(r.items) ? r.items : [],
    subtotal: n(r.subtotal ?? r.total_amount),
    discountPercent: n(r.discount_percent),
    discountAmount: n(r.discount_amount),
    deliveryFee: n(r.delivery_fee),
    total: n(r.total_amount),
    status: r.status,
    paymentStatus: r.payment_status,
    paymentMethod: r.payment_method,
    paidAt: r.paid_at,
    cashReceived: r.cash_received,
    changeAmount: r.change_amount,
    shiftId: r.shift_id,
    cashierName: r.cashier_name,
    notes: r.notes,
    deviceId: r.device_id ?? undefined,
    createdByName: r.created_by_name ?? null,
    createdDeviceLabel: r.created_device_label ?? null,
    lastEditedByName: r.last_edited_by_name ?? null,
    lastEditedDeviceLabel: r.last_edited_device_label ?? null,
    lastEditedAt: r.last_edited_at ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    serverVersion: r.version == null ? undefined : n(r.version),
    source: r.source,
    dataQuality: r.data_quality ?? [],
    precheckAt: r.precheck_at ?? null,
    kitchenSentAt: r.kitchen_sent_at ?? null,
    reopenedAt: r.reopened_at ?? null,
    reopenPaidAmount: r.reopen_paid_amount == null ? null : n(r.reopen_paid_amount),
    reopenPaidMethod: r.reopen_paid_method ?? null,
    reopenRefundShiftId: r.reopen_refund_shift_id ?? null,
  }
}

export function shiftFromRow(r: Row): Shift {
  return {
    id: r.id,
    number: r.number,
    cashierName: r.cashier_name,
    openedAt: r.opened_at,
    closedAt: r.closed_at,
    initialCash: n(r.initial_cash),
    countedCash: r.counted_cash,
    autoWindow: r.auto_window ?? null,
    openingCashConfirmedAt: r.opening_cash_confirmed_at ?? null,
    status: r.status,
    notes: r.notes,
    zSnapshot: (r.z_snapshot ?? null) as ShiftSummary | null,
    version: r.version == null ? undefined : n(r.version),
    source: r.source,
  }
}

export function menuFromRow(r: Row): MenuItemRow {
  return {
    id: r.id,
    categoryId: r.category_id,
    nameRu: r.name_ru,
    nameUz: r.name_uz,
    nameEn: r.name_en,
    descriptionRu: r.description_ru,
    price: n(r.price),
    available: r.available !== false,
    isDeleted: r.is_deleted === true,
    isKitchen: typeof r.is_kitchen === 'boolean' ? r.is_kitchen : null,
    unit: r.unit ?? 'portion',
    pricePerKg: r.price_per_kg,
    imageUrl: r.image_url,
    weight: r.weight,
    kcal: r.kcal,
    sortOrder: n(r.sort_order),
    needsReview: r.needs_review === true,
    kind: r.kind ?? null,
    options: r.options && typeof r.options === 'object' ? r.options : null,
  }
}

export const categoryFromRow = (r: Row): CategoryRow => ({
  id: r.id, titleRu: r.title_ru, titleUz: r.title_uz, titleEn: r.title_en, sortOrder: n(r.sort_order), isActive: r.is_active !== false,
})
export const tableFromRow = (r: Row): TableRow => ({
  id: r.id, label: r.name, zone: r.zone, seats: r.capacity ?? null, sortOrder: n(r.sort_order),
})


/** Локальный заказ -> payload order.upsert (только серверные поля). */
export function orderToPayload(o: Order, extra: Record<string, unknown> = {}) {
  const { dirty: _d, updatedAt: _u, serverVersion: _v, source: _s, reopenPaidAmount: _ra, reopenPaidMethod: _rm, reopenRefundShiftId: _rs, ...rest } = o
  // precheckAt: undefined — не трогать на сервере; null — снять «Счёт выдан» (0013)
  return { ...rest, ...extra }
}
export function shiftToPayload(s: Shift) {
  return {
    id: s.id, number: s.number, openedAt: s.openedAt, closedAt: s.closedAt ?? null, initialCash: s.initialCash,
    countedCash: s.countedCash ?? null, status: s.status, cashierName: s.cashierName, notes: s.notes ?? null,
  }
}
