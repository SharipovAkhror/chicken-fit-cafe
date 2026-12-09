import { afterEach, describe, expect, it, vi } from 'vitest'
import { ServerError, supabaseApi, type Api, type PullResult } from '@/data/api'
import { readKitchenTickets } from '@/data/kitchen'
import { LocalDb } from '@/data/local-db'
import { enqueue } from '@/data/outbox'
import { saveSession } from '@/data/session'
import { applyPull, SyncEngine } from '@/data/sync'

const at = '2026-11-29T15:00:00Z'
const empty: PullResult = {
  staff: { id: 'cash', name: 'Касса', role: 'cashier' }, server_time: at,
  orders: [], shifts: [], menu: [], categories: [], tables: [],
}
const order = {
  id: 'order', order_number: '1', order_type: 'dine_in', status: 'sent', payment_status: 'unpaid',
  items: [{ id: 'meal', name: 'Обед', qty: 1, price: 15000, isKitchen: true }],
  created_at: at, updated_at: at, kitchen_sent_at: at,
}
const tables = Array.from({ length: 8 }, (_, n) => ({ id: String(n + 1), name: `Стол ${n + 1}`, zone: 'Зал', capacity: 4, sort_order: n + 1 }))

const stores: LocalDb[] = []
const engines: SyncEngine[] = []
function openStore() {
  const db = new LocalDb(crypto.randomUUID())
  stores.push(db)
  return db
}

afterEach(async () => {
  for (const engine of engines.splice(0)) engine.stop()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  await Promise.all(stores.splice(0).map((db) => db.delete()))
})

describe('pull persistence', () => {
  it('makes no order or table writes on three identical pulls with eight tables', async () => {
    const db = openStore()
    const snapshot = { ...empty, tables, orders: [order] }
    await applyPull(db, snapshot, true)
    const clear = vi.spyOn(db.diningTables, 'clear')
    const deleteTables = vi.spyOn(db.diningTables, 'bulkDelete')
    const putTables = vi.spyOn(db.diningTables, 'bulkPut')
    const putOrder = vi.spyOn(db.orders, 'put')
    const putOrders = vi.spyOn(db.orders, 'bulkPut')

    for (let pull = 0; pull < 3; pull++) await applyPull(db, snapshot)

    expect({
      tableClears: clear.mock.calls.length,
      tableRowsDeleted: deleteTables.mock.calls.reduce((count, [ids]) => count + ids.length, 0),
      tableRowsWritten: putTables.mock.calls.reduce((count, [rows]) => count + rows.length, 0),
      orderRowsWritten: putOrders.mock.calls.reduce((count, [rows]) => count + rows.length, putOrder.mock.calls.length),
    }).toEqual({ tableClears: 0, tableRowsDeleted: 0, tableRowsWritten: 0, orderRowsWritten: 0 })
    expect(await db.orders.count()).toBe(1)
    expect(await db.diningTables.count()).toBe(8)
  })

  it('writes only changed tables and waits until a blocked floor edit is resolved', async () => {
    const db = openStore()
    await applyPull(db, { ...empty, tables })
    await db.diningTables.update('2', { label: 'Локальное название' })
    await enqueue(db, 'table.upsert', '2', { id: '2', name: 'Локальное название' })
    await db.outbox.toCollection().modify({ blocked: true })
    const put = vi.spyOn(db.diningTables, 'bulkPut')
    const remove = vi.spyOn(db.diningTables, 'bulkDelete')
    const changed = [...tables.slice(1, 7), { ...tables[7], capacity: 6 }, { ...tables[0], id: '9' }]

    await applyPull(db, { ...empty, tables: changed })
    expect(await db.diningTables.get('2')).toMatchObject({ label: 'Локальное название' })
    expect(put).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()

    await db.outbox.clear()
    await applyPull(db, { ...empty, tables: changed })
    expect(remove).toHaveBeenCalledExactlyOnceWith(['1'])
    expect(put).toHaveBeenCalledExactlyOnceWith(expect.arrayContaining([
      expect.objectContaining({ id: '2', label: 'Стол 2' }),
      expect.objectContaining({ id: '8', seats: 6 }),
      expect.objectContaining({ id: '9' }),
    ]))
    expect(put.mock.calls[0][0]).toHaveLength(3)
    expect(await db.diningTables.count()).toBe(8)
  })

  it('updates clean orders, including changes with the same timestamp, and preserves dirty and blocked orders', async () => {
    const db = openStore()
    const orders = [order, ...['dirty', 'blocked-target', 'blocked-source'].map((id) => ({ ...order, id }))]
    await applyPull(db, { ...empty, orders }, true)
    await db.orders.update('dirty', { notes: 'Правка кассира', dirty: true })
    await enqueue(db, 'order.merge', 'blocked-target', { id: 'blocked-target', sourceId: 'blocked-source' })
    await db.outbox.toCollection().modify({ blocked: true })
    const put = vi.spyOn(db.orders, 'bulkPut')

    await applyPull(db, { ...empty, orders: orders.map((row) => ({ ...row, status: 'ready' })) })

    expect(put).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ id: order.id, status: 'ready' })])
    expect(await db.orders.get('dirty')).toMatchObject({ notes: 'Правка кассира', dirty: true, status: 'sent' })
    expect(await db.orders.get('blocked-target')).toMatchObject({ status: 'sent' })
    expect(await db.orders.get('blocked-source')).toMatchObject({ status: 'sent' })
  })

  it('skips empty KDS deltas and still reconciles an empty full kitchen snapshot', async () => {
    const db = openStore()
    const kitchen = { ...empty, staff: { id: 'k', name: 'Кухня', role: 'kitchen' as const }, tables }
    await applyPull(db, { ...kitchen, orders: [order, { ...order, id: 'pending' }] }, true)
    await enqueue(db, 'order.set_status', 'pending', { id: 'pending', status: 'cooking' })
    const read = vi.spyOn(db.kv, 'get')
    const write = vi.spyOn(db.kv, 'put')

    await applyPull(db, kitchen)
    expect(read).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
    expect(await readKitchenTickets(db, 'k')).toHaveLength(2)

    await applyPull(db, kitchen, true)
    expect(await readKitchenTickets(db, 'k')).toEqual([expect.objectContaining({ id: 'pending' })])
  })
})

describe('sync scheduling', () => {
  it('coalesces remote bursts and an adjacent online sync while retaining polling after a burst', async () => {
    const db = openStore()
    await saveSession(db, { token: 'token', expiresAt: '2099-01-01T00:00:00Z', staff: empty.staff })
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const window = new EventTarget()
    vi.stubGlobal('window', window)
    vi.stubGlobal('document', new EventTarget())
    let change!: Parameters<Api['subscribe']>[0]
    const pull = vi.fn<Api['pull']>().mockResolvedValue(empty)
    const applyMutation = vi.fn<Api['applyMutation']>().mockResolvedValue({ duplicate: false, result: {} })
    const engine = new SyncEngine(db, { ...supabaseApi, pull, applyMutation, subscribe: (listener) => { change = listener; return () => {} } }, true)
    engines.push(engine)
    const sync = vi.spyOn(engine, 'sync')
    engine.start()
    await sync.mock.results[0].value
    const refreshCounts = vi.spyOn(engine, 'refreshCounts')
    const emit = () => change({ entity: 'orders', id: order.id, op: 'UPDATE' })

    for (let n = 0; n < 5; n++) emit()
    const immediateCountReads = refreshCounts.mock.calls.length
    await vi.advanceTimersByTimeAsync(199)
    expect(pull).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await sync.mock.results[1].value
    expect(pull).toHaveBeenCalledTimes(2)
    const burstCountReads = refreshCounts.mock.calls.length

    await enqueue(db, 'order.upsert', order.id, { id: order.id }, 'queued-offline')
    pull.mockRejectedValueOnce(new ServerError('Сеть недоступна', false))
    applyMutation.mockRejectedValueOnce(new ServerError('Сеть недоступна', false))
    window.dispatchEvent(new Event('offline'))
    await engine.sync()
    expect(await db.outbox.toArray()).toMatchObject([{ mutationId: 'queued-offline', attempts: 1 }])
    await vi.advanceTimersByTimeAsync(2000)

    emit()
    window.dispatchEvent(new Event('online'))
    await sync.mock.results[3].value
    await vi.advanceTimersByTimeAsync(200)
    await sync.mock.results[4]?.value
    expect(await db.outbox.count()).toBe(0)
    expect({ immediateCountReads, burstCountReads, pullsAfterReconnect: pull.mock.calls.length })
      .toEqual({ immediateCountReads: 0, burstCountReads: 1, pullsAfterReconnect: 4 })

    await vi.advanceTimersByTimeAsync(12_600)
    await sync.mock.results[4].value
    expect(pull).toHaveBeenCalledTimes(5)
  })

  it('follows up on a kitchen signal received after the in-flight pull took its snapshot', async () => {
    const db = openStore()
    const kitchen = { ...empty, staff: { id: 'k', name: 'Кухня', role: 'kitchen' as const } }
    await saveSession(db, { token: 'token', expiresAt: '2099-01-01T00:00:00Z', staff: kitchen.staff })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    let change!: Parameters<Api['subscribe']>[0]
    const beganPull = Promise.withResolvers<void>()
    const firstSnapshot = Promise.withResolvers<PullResult>()
    const pull = vi.fn<Api['pull']>()
      .mockImplementationOnce(() => { beganPull.resolve(); return firstSnapshot.promise })
      .mockResolvedValue({ ...kitchen, orders: [{ ...order, status: 'ready' }] })
    const engine = new SyncEngine(db, { ...supabaseApi, pull, subscribe: (listener) => { change = listener; return () => {} } }, true)
    engines.push(engine)
    const sync = vi.spyOn(engine, 'sync')
    engine.start()
    await beganPull.promise

    change({ entity: 'orders', id: order.id, op: 'UPDATE' })
    await vi.advanceTimersByTimeAsync(200)
    expect(pull).toHaveBeenCalledTimes(1)
    firstSnapshot.resolve({ ...kitchen, orders: [order] })
    await sync.mock.results[0].value
    await sync.mock.results[2].value

    expect(pull).toHaveBeenCalledTimes(2)
    expect(await readKitchenTickets(db, 'k')).toEqual([expect.objectContaining({ id: order.id, status: 'ready' })])
  })
})
