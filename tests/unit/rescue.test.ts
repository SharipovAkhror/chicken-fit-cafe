import { describe, expect, it, beforeEach } from 'vitest'
import { captureSnapshot } from '@/features/rescue/snapshot'
import { parseLegacy } from '@/features/rescue/parse'
import { captureAndStore, enqueueImport, uploadPending, verifyImport } from '@/features/rescue/rescue'
import { buildBackup, restoreBackup } from '@/features/rescue/backup'
import { LocalDb } from '@/data/local-db'
import type { Api } from '@/data/api'
import { enqueue, flushOutbox } from '@/data/outbox'
import type { MenuItemRow } from '@/data/local-db'
import { uuidv4 } from '@/domain/ids'
import { RecordingStorage, buildFixture, baseMenu } from './fixtures'

const NOW = new Date('2026-10-04T04:00:00Z')
const importedProduct: MenuItemRow = {
  id: 'catalog-product', categoryId: 'chicken', nameRu: 'Товар из кассы', price: 12000, available: true,
  isDeleted: false, isKitchen: false, unit: 'portion', sortOrder: 3, needsReview: false,
}

/** Мини-сервер в памяти, повторяющий семантику RPC (идемпотентность, legacy skip-if-exists). */
function fakeApi() {
  const applied = new Set<string>()
  const orders = new Map<string, Record<string, unknown>>()
  const shifts = new Map<string, Record<string, unknown>>()
  const snapshots = new Map<string, unknown>()
  const calls: string[] = []
  const api: Api = {
    login: async () => ({ error: 'invalid_pin' }),
    logout: async () => {},
    async applyMutation(_t, id, kind, payload) {
      calls.push(kind)
      if (applied.has(id)) return { duplicate: true, result: null }
      applied.add(id)
      const p = payload as Record<string, unknown>
      if (kind === 'legacy.order' && !orders.has(p.id as string)) {
        const shiftOk = !p.shiftId || shifts.has(p.shiftId as string)
        if (!shiftOk) throw new Error('shift fk')
        orders.set(p.id as string, p)
      }
      if (kind === 'legacy.shift' && !shifts.has(p.id as string)) shifts.set(p.id as string, p)
      return { duplicate: false, result: null }
    },
    pull: async () => ({ server_time: NOW.toISOString(), staff: { id: '1', name: 'A', role: 'admin' }, orders: [], shifts: [], menu: [], categories: [], tables: [] }),
    async storeSnapshot(s) {
      const sha = (s as { sha256: string }).sha256
      const dup = snapshots.has(sha)
      snapshots.set(sha, s)
      return { id: sha, duplicate: dup }
    },
    saveRescueReport: async () => {},
    async rescueVerify() {
      const byDay: Record<string, { count: number; total: number }> = {}
      for (const o of orders.values()) {
        const sh = o.shiftId ? shifts.get(o.shiftId as string) : null
        const ts = (sh ? sh.openedAt : o.createdAt) as string
        const d = new Date(Date.parse(ts) + 5 * 3600_000).toISOString().slice(0, 10)
        byDay[d] = { count: (byDay[d]?.count ?? 0) + 1, total: (byDay[d]?.total ?? 0) + (o.total as number) }
      }
      return { orders_by_day: byDay, orders: orders.size, shifts: shifts.size }
    },
    async rescueVerifyReceipts(_token, refs) {
      const matches = refs.map((ref) => ({
        ref, row: orders.get(ref.id),
      }))
      return {
        checked: refs.length,
        missing: matches.filter(({ row }) => !row).length,
        conflicting: matches.filter(({ ref, row }) => row && (row.total !== ref.total || row.paymentStatus !== ref.payment_status)).length,
      }
    },
    reportShift: async () => ({}),
    reportSales: async () => ({}),
    subscribe: () => () => {},
  }
  return { api, orders, shifts, snapshots, calls }
}

describe('snapshot', () => {
  it('только читает localStorage, берёт все cf/chickenfit ключи и маскирует PIN', async () => {
    const init = buildFixture()
    const st = new RecordingStorage(init)
    const snap = await captureSnapshot(st, { deviceId: 'dev1', origin: 'test', userAgent: 'ua' })
    expect(st.writes).toEqual([])
    expect(st.dump()).toEqual(init)
    expect(snap!.keys.unrelated_key).toBeUndefined()
    expect(snap!.keys.chickenfit_outbox_menu_v1).toBe('{broken json') // сырые данные как есть, даже битые
    expect(snap!.keys['cf-pos-user']).not.toContain('1234')
    expect(Object.keys(snap!.keys)).toHaveLength(Object.keys(init).length - 1)
    const again = await captureSnapshot(st, { deviceId: 'dev1', origin: 'test', userAgent: 'ua' })
    expect(again!.sha256).toBe(snap!.sha256)
  })
  it('пустое хранилище — нет снимка', async () => {
    expect(await captureSnapshot(new RecordingStorage({ other: '1' }), { deviceId: 'd', origin: '', userAgent: '' })).toBeNull()
  })
})

describe('parseLegacy', () => {
  it('объединяет 500 последних заказов и outbox: восстанавливает старые заказы сверх лимита', async () => {
    const p = await parseLegacy(buildFixture(), { baseMenu, now: NOW })
    const real = p.orders.filter((o) => !o.dataQuality?.includes('legacy_draft'))
    expect(real).toHaveLength(620)
    expect(p.report.ordersFromMainKey).toBe(500)
    expect(p.report.mainKeyAtCap).toBe(true)
    expect(p.report.ordersOnlyInOutbox).toBe(120)
    expect(new Set(real.map((o) => o.id)).size).toBe(620)
    expect(p.report.errors.some((e) => e.includes('chickenfit_outbox_menu_v1'))).toBe(true)
    expect(p.report.flags.shift_inferred).toBe(10)
    const sum = real.reduce((s, o) => s + o.total, 0)
    expect(Object.values(p.report.byDay).reduce((s, d) => s + d.total, 0)).toBe(sum)
  })
  it('черновики: свободный -> открытый заказ, привязанный к заказу -> только в отчёт', async () => {
    const p = await parseLegacy(buildFixture(), { baseMenu, now: NOW })
    const drafts = p.orders.filter((o) => o.dataQuality?.includes('legacy_draft'))
    expect(drafts).toHaveLength(1)
    expect(drafts[0]).toMatchObject({ tableId: '3', status: 'open', paymentStatus: 'unpaid', total: 16000 })
    expect(p.report.draftsLinked).toEqual([{ key: 'table_5', activeOrderId: 'order_x', items: 1 }])
  })
  it('меню: menu.json + правки + свои позиции − удалённые', async () => {
    const p = await parseLegacy(buildFixture(), { baseMenu, now: NOW })
    const byId = Object.fromEntries(p.menu.map((m) => [m.id, m]))
    expect(byId['combo-chicken'].price).toBe(47000)
    expect(byId['combo-chicken'].isKitchen).toBe(true)
    expect(byId['cola'].isKitchen).toBe(false)
    expect(byId['custom-1']).toMatchObject({ nameRu: 'Лаваш домашний', categoryId: 'chicken' })
    expect(byId['db-only-item']).toEqual({ id: 'db-only-item', available: false })
    expect(byId['old-item']).toEqual({ id: 'old-item', isDeleted: true })
  })

  it('восстанавливает полные записи 24 товаров, оставшихся только в очереди v1', async () => {
    const queued = Array.from({ length: 24 }, (_, index) => ({
      id: `saved-offline-${index}`, type: 'upsert',
      payload: { id: `saved-offline-${index}`, name_ru: `Товар ${index}`, price: 19000, category_id: 'chicken', available: true },
    }))
    const keys = { chickenfit_outbox_menu_v1: JSON.stringify([
      ...queued,
      { id: 'change-only', type: 'upsert', payload: { id: 'change-only', available: false } },
      { id: 'removed', type: 'delete', payload: { id: 'removed' } },
    ]) }
    const parsed = await parseLegacy(keys, { baseMenu, now: NOW })
    expect(parsed.report.menuOnlyInOutbox).toBe(24)
    expect(parsed.deviceMenuIds).toEqual(new Set(queued.map((entry) => entry.id)))
    expect(parsed.menu.find((m) => m.id === 'saved-offline-23')).toMatchObject({ nameRu: 'Товар 23', price: 19000, categoryId: 'chicken' })
    expect(parsed.menu.some((m) => m.id === 'change-only' || m.id === 'removed')).toBe(false)
  })
  it('старые незакрытые кухонные статусы не всплывают на кухне', async () => {
    const keys = { chickenfit_pos_orders_v1: JSON.stringify([{ id: 'order_1', orderNumber: '#1', createdAt: '2026-09-20T10:00:00Z', items: [], total: 1000, status: 'pending' }]) }
    const p = await parseLegacy(keys, { now: NOW })
    expect(p.orders[0]).toMatchObject({ status: 'served', paymentStatus: 'paid', paidAt: '2026-09-20T10:00:00Z' })
    expect(p.orders[0].dataQuality).toEqual(expect.arrayContaining(['kitchen_status_stale', 'payment_inferred', 'payment_date_inferred', 'shift_inferred', 'cashier_unknown']))
  })
  it('восстанавливает время оплаты со старого чека по Самарканду и помечает вывод часового пояса', async () => {
    const order = { id: 'old-paid', createdAt: '2026-09-20T18:50:00Z', status: 'cooking', isPaid: true, total: 1000, items: [] }
    const keys = { chickenfit_pos_orders_v1: JSON.stringify([
      { ...order, paidAt: '21.09.2026 00:01:02' },
      { ...order, id: 'bad-date', paidAt: '31.09.2026 00:01:02' },
    ]) }
    const { orders } = await parseLegacy(keys, { now: NOW })
    const paid = orders.find((entry) => entry.legacyId === order.id)
    expect(paid).toMatchObject({ status: 'served', paidAt: '2026-09-21T00:01:02+05:00' })
    expect(paid?.dataQuality).toContain('payment_timezone_inferred')
    const invalid = orders.find((entry) => entry.legacyId === 'bad-date')
    expect(invalid?.paidAt).toBe(order.createdAt)
    expect(invalid?.dataQuality).toContain('payment_date_inferred')
  })

  it('сохраняет оплату без исходной даты отдельно от дня импорта', async () => {
    const keys = { chickenfit_pos_orders_v1: JSON.stringify([
      { id: 'undated', isPaid: true, createdAt: 'invalid', paidAt: '2026-02-30T10:00:00Z', total: 35000, items: [] },
      { id: 'paid-date-only', isPaid: true, paidAt: '21.09.2026 00:01:02', total: 120000, items: [] },
      { id: 'offsetless', isPaid: true, paidAt: '2026-09-20T21:00:00', total: 90000, items: [] },
    ]) }
    const { orders, report } = await parseLegacy(keys, { now: NOW })
    const undated = orders.find((entry) => entry.legacyId === 'undated')
    expect(undated).toMatchObject({ paymentStatus: 'paid', paidAt: null, total: 35000 })
    expect(undated?.dataQuality).toContain('payment_date_unknown')
    expect(orders.find((entry) => entry.legacyId === 'paid-date-only')).toMatchObject({
      createdAt: '2026-09-21T00:01:02+05:00', paidAt: '2026-09-21T00:01:02+05:00',
    })
    expect(orders.find((entry) => entry.legacyId === 'offsetless')?.paidAt).toBe('2026-09-20T21:00:00+05:00')
    expect(report.revenueByDay).toEqual({ '2026-09-20': 90000, '2026-09-21': 120000 })
  })
})

describe('rescue flow (IndexedDB + outbox)', () => {
  let db: LocalDb
  beforeEach(async () => {
    db = new LocalDb(`t-${Math.random()}`)
    await db.open()
  })

  it('полный цикл идемпотентен: повторный запуск не создаёт дублей и не трогает localStorage', async () => {
    const init = buildFixture()
    const st = new RecordingStorage(init)
    const { api, orders, shifts, snapshots } = fakeApi()

    const r1 = await captureAndStore(db, st, 'dev1')
    const r2 = await captureAndStore(db, st, 'dev1')
    expect(r2!.sha256).toBe(r1!.sha256)
    expect(await db.rescue.count()).toBe(1)

    await uploadPending(db, api)
    await uploadPending(db, api)
    expect(snapshots.size).toBe(1)

    await enqueueImport(db, r1!.sha256, { baseMenu, deviceId: 'dev1', now: NOW })
    const queued1 = await db.outbox.count()
    await enqueueImport(db, r1!.sha256, { baseMenu, deviceId: 'dev1', now: NOW })
    expect(await db.outbox.count()).toBe(queued1)

    const fr = await flushOutbox(db, api, 'tok')
    expect(fr.blocked).toBe(0)
    expect(await db.outbox.count()).toBe(0)
    expect(orders.size).toBe(621) // 620 + 1 черновик
    expect(shifts.size).toBe(2)

    // ещё раз всё с нуля: тот же результат на сервере
    await enqueueImport(db, r1!.sha256, { baseMenu, deviceId: 'dev1', now: NOW })
    await flushOutbox(db, api, 'tok')
    expect(orders.size).toBe(621)

    const v = await verifyImport(db, api, 'tok', r1!.sha256)
    expect(v.ok).toBe(true)
    expect(v.diff).toEqual([])

    expect(st.writes).toEqual([])
    expect(st.dump()).toEqual(init)
    expect(await db.orders.count()).toBe(621)
  })

  it('сверка ловит недостающие на сервере дни', async () => {
    const st = new RecordingStorage(buildFixture())
    const { api, orders } = fakeApi()
    const r = await captureAndStore(db, st, 'dev1')
    await enqueueImport(db, r!.sha256, { baseMenu, deviceId: 'dev1', now: NOW })
    await flushOutbox(db, api, 'tok')
    const first = [...orders.keys()][0]
    orders.delete(first)
    const v = await verifyImport(db, api, 'tok', r!.sha256)
    expect(v.ok).toBe(false)
    expect(v.diff).toHaveLength(1)
  })

  it('одинаковый итог дня не скрывает отсутствующий чек', async () => {
    const st = new RecordingStorage({ chickenfit_pos_orders_v1: JSON.stringify([
      { id: 'original', createdAt: '2026-09-20T10:00:00Z', total: 35000, status: 'completed', isPaid: true },
    ]) })
    const { api, orders } = fakeApi()
    const snapshot = await captureAndStore(db, st, 'dev1')
    await enqueueImport(db, snapshot!.sha256, { deviceId: 'dev1', now: NOW })
    await flushOutbox(db, api, 'tok')
    const [[id, order]] = [...orders]
    orders.delete(id)
    orders.set('different-id', { ...order, id: 'different-id', legacyId: 'different-receipt' })
    const verified = await verifyImport(db, api, 'tok', snapshot!.sha256)
    expect(verified.diff).toEqual([])
    expect(verified.receipts).toEqual({ checked: 1, missing: 1, conflicting: 0 })
    expect(verified.ok).toBe(false)
  })

  it('сетевая ошибка: очередь сохраняется целиком, порядок не нарушается', async () => {
    const st = new RecordingStorage(buildFixture())
    const { api } = fakeApi()
    const r = await captureAndStore(db, st, 'dev1')
    await enqueueImport(db, r!.sha256, { baseMenu, deviceId: 'dev1', now: NOW })
    const total = await db.outbox.count()
    const broken: Api = { ...api, applyMutation: async () => { throw new TypeError('Failed to fetch') } }
    const fr = await flushOutbox(db, broken, 'tok')
    expect(fr.stoppedBy).toBe('network')
    expect(await db.outbox.count()).toBe(total)
  })

  it('снимок старой кассы оставляет актуальные товары в продаже и скрывает только восстановленных кандидатов', async () => {
    const st = new RecordingStorage(buildFixture())
    const r = await captureAndStore(db, st, 'dev1')
    await db.menu.put(importedProduct)
    await enqueueImport(db, r!.sha256, { baseMenu, deviceId: 'dev1', now: NOW })
    expect(await db.menu.get(importedProduct.id)).toEqual(importedProduct)
    expect(await db.menu.get('custom-1')).toMatchObject({ available: false, needsReview: true })
    expect(await db.outbox.where('entityId').equals(importedProduct.id).count()).toBe(0)
    expect(await db.outbox.where('entityId').equals('old-item').count()).toBe(0)
  })

  it('устаревшее задание автосверки не отправляется даже из старой очереди', async () => {
    const { api, calls } = fakeApi()
    await enqueue(db, 'menu.upsert', importedProduct.id, { available: false, id: importedProduct.id, needsReview: true })
    await enqueue(db, 'menu.upsert', importedProduct.id, { available: false, id: importedProduct.id })
    expect(await flushOutbox(db, api, 'tok')).toMatchObject({ needsFullPull: true, sent: 1 })
    expect(calls).toEqual(['menu.upsert'])
    expect(await db.outbox.count()).toBe(0)
  })

  it('бэкап: экспорт и восстановление на чистом устройстве', async () => {
    const st = new RecordingStorage(buildFixture())
    const r = await captureAndStore(db, st, 'dev1')
    await enqueueImport(db, r!.sha256, { baseMenu, deviceId: 'dev1', now: NOW })
    const file = JSON.parse(JSON.stringify(await buildBackup(db)))
    const db2 = new LocalDb(`t2-${Math.random()}`)
    const res = await restoreBackup(db2, file)
    expect(res.snapshots).toEqual([r!.sha256])
    await enqueueImport(db2, r!.sha256, { baseMenu, deviceId: 'dev2', now: NOW })
    expect(await db2.outbox.count()).toBe(await db.outbox.count())
    await expect(restoreBackup(db2, { foo: 1 })).rejects.toThrow()
  })

  it('бэкап сохраняет каталог, смену и точные id отложенных операций', async () => {
    const shiftId = uuidv4()
    const mutationId = uuidv4()
    const secondProduct = { ...importedProduct, id: 'existing-live-id', nameRu: 'Старое название' }
    await db.shifts.add({ id: shiftId, cashierName: 'Кассир', status: 'closed', openedAt: NOW.toISOString(), initialCash: 0 })
    await db.menu.bulkAdd([importedProduct, secondProduct])
    await db.categories.add({ id: 'chicken', titleRu: 'Курица', sortOrder: 1, isActive: true })
    await enqueue(db, 'menu.upsert', importedProduct.id, importedProduct, mutationId)
    const backup = JSON.parse(JSON.stringify(await buildBackup(db)))
    const db2 = new LocalDb(`backup-${Math.random()}`)
    await db2.menu.add({ ...secondProduct, nameRu: 'Живой каталог' })
    expect(await restoreBackup(db2, backup)).toMatchObject({ menu: 1, shifts: 1, queued: 1 })
    expect(await restoreBackup(db2, backup)).toMatchObject({ menu: 0, shifts: 0, queued: 0 })
    expect(await db2.menu.get(secondProduct.id)).toMatchObject({ nameRu: 'Живой каталог' })
    expect(await db2.categories.get('chicken')).toMatchObject({ titleRu: 'Курица' })
    expect(await db2.outbox.toArray()).toMatchObject([
      { kind: 'shift.upsert', payload: { id: shiftId, _backupRestore: true } },
      { kind: 'menu.upsert', mutationId, payload: { id: importedProduct.id } },
    ])
  })
})
