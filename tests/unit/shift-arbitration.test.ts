import { afterEach, expect, it, vi } from 'vitest'
import { ServerError, supabaseApi, type Api } from '@/data/api'
import { kvGet, kvSet, LocalDb, PULL_CURSOR_KEY } from '@/data/local-db'
import { enqueue, flushOutbox } from '@/data/outbox'
import { saveSession } from '@/data/session'
import { dismissShiftAliasNotice, getShiftAlias, listShiftAliasNotices } from '@/data/shift-aliases'
import { applyPull, SyncEngine } from '@/data/sync'
import type { Shift } from '@/domain/order'
import { closeShift, newOrder, pay, saveDraftLocal, saveOrder } from '@/features/pos/actions'

vi.mock('@/features/app/runtime', () => ({ getEngine: () => ({ kick() {} }) }))

const at = '2026-11-29T13:00:00Z'
const closedAt = '2026-11-29T15:00:00Z'
const loser: Shift = { id: 'loser', cashierName: 'Касса 2', openedAt: at, status: 'open', initialCash: 20_000, dirty: true }
const canonical: Shift = { ...loser, id: 'canonical', cashierName: 'Касса 1', initialCash: 50_000, dirty: false }
const opening = { id: loser.id, initialCash: loser.initialCash, openedAt: at, status: 'open' }
const closing = { ...opening, countedCash: 30_000, closedAt, status: 'closed', notes: 'Пересчёт' }
const conflict = { id: loser.id, canonical_shift_id: canonical.id }
const openAck = { duplicate: true, result: { ...conflict, ignored: 'shift_open_conflict' } }
const closeAck = { duplicate: false, result: { ...conflict, ignored: 'shift_alias_close', counted_cash: 30_000, closed_at: closedAt } }
const accepted = { duplicate: false, result: {} }
const stores: LocalDb[] = []

function openStore() {
  const db = new LocalDb(crypto.randomUUID())
  stores.push(db)
  return db
}

afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(stores.splice(0).map((db) => db.delete()))
})

it('rebinds orders after a duplicate opening ACK and keeps the queued order and close unchanged', async () => {
  const db = openStore()
  const ghostClose: Shift = { ...loser, status: 'closed', closedAt, countedCash: 30_000 }
  const unrelated: Shift = { ...canonical, id: 'earlier', status: 'closed', countedCash: 80_000 }
  await db.shifts.bulkPut([ghostClose, canonical, unrelated])
  const paid = {
    ...newOrder({ type: 'takeaway', cashierName: loser.cashierName, deviceId: 'B', shiftId: loser.id }),
    id: 'paid', number: '014', status: 'completed' as const, paymentStatus: 'paid' as const, total: 10_000,
  }
  const draft = { ...paid, id: 'draft', number: '', dirty: true, notes: 'Добавить соус' }
  const other = { ...paid, id: 'other', shiftId: unrelated.id }
  await db.orders.bulkPut([paid, draft, other])
  await enqueue(db, 'shift.upsert', loser.id, opening, 'open-id')
  await enqueue(db, 'order.upsert', paid.id, paid, 'paid-id')
  await enqueue(db, 'shift.upsert', loser.id, closing, 'close-id')
  let time = 100
  const applyMutation = vi.fn<Api['applyMutation']>()
    .mockRejectedValueOnce(new ServerError('Lost RPC response', false))
    .mockResolvedValueOnce(openAck)
    .mockImplementationOnce(async () => {
      expect(await db.shifts.get(loser.id)).toBeUndefined()
      expect(await db.orders.get(draft.id)).toEqual({ ...draft, shiftId: canonical.id })
      return accepted
    })
    .mockRejectedValueOnce(new ServerError('Offline during close', false))
    .mockResolvedValueOnce(closeAck)
  const api = { ...supabaseApi, applyMutation }

  expect(await flushOutbox(db, api, 'token', () => time)).toMatchObject({ sent: 0, stoppedBy: 'network' })
  expect(await db.shifts.get(loser.id)).toEqual(ghostClose)
  expect(await db.outbox.count()).toBe(3)

  // The second pass can try other shifts, but the order referencing this opening must wait.
  expect(await flushOutbox(db, api, 'token', () => time)).toMatchObject({ sent: 0 })
  expect(applyMutation).toHaveBeenCalledTimes(1)
  time += 2_000
  expect(await flushOutbox(db, api, 'token', () => time)).toMatchObject({ sent: 2, needsFullPull: true })
  expect(applyMutation.mock.calls.slice(1)).toEqual([
    ['token', 'open-id', 'shift.upsert', opening],
    ['token', 'paid-id', 'order.upsert', paid],
    ['token', 'close-id', 'shift.upsert', closing],
  ])
  expect(await db.outbox.toArray()).toMatchObject([{ mutationId: 'close-id', payload: closing }])
  expect(await db.orders.get(paid.id)).toEqual({ ...paid, shiftId: canonical.id })
  expect(await db.orders.get(other.id)).toEqual(other)
  expect(await db.shifts.toArray()).toEqual([canonical, unrelated])
  const [{ id, alias }] = await listShiftAliasNotices(db)
  expect(alias).toEqual({ canonicalId: canonical.id, opening: { dismissed: false } })

  time += 2_000
  expect(await flushOutbox(db, api, 'token', () => time)).toMatchObject({ sent: 1, needsFullPull: true })
  expect(applyMutation).toHaveBeenLastCalledWith('token', 'close-id', 'shift.upsert', closing)
  // Dismissing the banner seen by another tab must leave a later close visible.
  await dismissShiftAliasNotice(db, id, alias)
  expect(await listShiftAliasNotices(db)).toEqual([{
    id, alias: { canonicalId: canonical.id, opening: { dismissed: true }, closing: { dismissed: false, cash: 30_000 } },
  }])
  expect(await db.shifts.get(canonical.id)).toEqual(canonical)
  expect(await db.outbox.count()).toBe(0)
})

it('keeps the alias active for stale editors and close forms without restoring the ghost', async () => {
  const db = openStore()
  const staleDraft = newOrder({ type: 'takeaway', cashierName: loser.cashierName, deviceId: 'B', shiftId: loser.id })
  await db.shifts.bulkPut([loser, canonical])
  await enqueue(db, 'shift.upsert', loser.id, opening, 'open-id')
  await flushOutbox(db, { ...supabaseApi, applyMutation: async () => openAck }, 'token')

  await expect(saveDraftLocal(db, staleDraft)).resolves.toBeUndefined()
  expect(await db.orders.get(staleDraft.id)).toMatchObject({ shiftId: canonical.id, dirty: true })
  await expect(saveOrder(db, staleDraft)).resolves.toMatchObject({ shiftId: canonical.id })
  await expect(closeShift(db, loser, 60_000, 'Введено в старой форме')).resolves.toMatchObject({ countedCash: 60_000 })
  expect(await db.shifts.toArray()).toEqual([canonical])
  expect(await db.outbox.toArray()).toMatchObject([
    { kind: 'order.upsert', payload: { shiftId: canonical.id } },
    { kind: 'shift.upsert', payload: { id: loser.id, status: 'closed', countedCash: 60_000, notes: 'Введено в старой форме' } },
  ])
})

it('restores a rejected offline payment as a draft on the canonical shift', async () => {
  const db = openStore()
  // Older caches may have an order and queue without a shift row.
  const order = {
    ...newOrder({ type: 'takeaway', cashierName: loser.cashierName, deviceId: 'B', shiftId: loser.id }),
    paymentStatus: 'paid' as const, paidAt: at, total: 10_000,
  }
  await db.orders.put(order)
  await enqueue(db, 'shift.upsert', loser.id, opening)
  await enqueue(db, 'order.upsert', order.id, order)
  const applyMutation = vi.fn<Api['applyMutation']>().mockResolvedValueOnce(openAck)
    .mockResolvedValueOnce({ duplicate: false, result: { ignored: 'payment_shift_closed', status: null } })
  await flushOutbox(db, { ...supabaseApi, applyMutation }, 'token')
  expect(await db.orders.get(order.id)).toMatchObject({
    shiftId: canonical.id, dirty: true, paymentStatus: 'unpaid', paidAt: null, total: 10_000,
  })
})

it('persists the full pull request when the first pull after reconciliation fails', async () => {
  const db = openStore()
  const staff = { id: 'cash', name: 'Касса', role: 'cashier' as const }
  await saveSession(db, { token: 'token', staff, expiresAt: '2099-01-01T00:00:00Z' })
  await kvSet(db, PULL_CURSOR_KEY, { scope: 'cashier:cash', at })
  await enqueue(db, 'shift.upsert', loser.id, opening, 'open-id')
  const pull = vi.fn<Api['pull']>()
    .mockRejectedValueOnce(new ServerError('Offline', false))
    .mockResolvedValueOnce({
      staff, server_time: closedAt,
      shifts: [{ id: canonical.id, status: 'open', opened_at: at, cashier_name: canonical.cashierName, initial_cash: canonical.initialCash }],
      orders: [], menu: [], categories: [], tables: [],
    })
  const api = { ...supabaseApi, pull, applyMutation: async () => openAck }
  await new SyncEngine(db, api, true).sync()
  expect(await kvGet(db, PULL_CURSOR_KEY)).toBeUndefined()
  await new SyncEngine(db, api, true).sync()
  expect(pull.mock.calls).toEqual([['token', null], ['token', null]])
  expect(await db.shifts.get(canonical.id)).toMatchObject({ initialCash: canonical.initialCash, status: 'open' })
})

it('keeps pending evidence and unrelated cache rows if a conflict ACK identifies a different shift', async () => {
  const db = openStore()
  await db.shifts.bulkPut([loser, canonical])
  await enqueue(db, 'shift.upsert', loser.id, opening, 'open-id')
  const applyMutation = async () => ({ ...openAck, result: { ...openAck.result, id: canonical.id } })
  expect(await flushOutbox(db, { ...supabaseApi, applyMutation }, 'token')).toMatchObject({ sent: 0, failed: 1 })
  expect(await db.shifts.toArray()).toEqual([canonical, loser])
  expect(await db.outbox.toArray()).toMatchObject([{ mutationId: 'open-id', payload: opening }])
  expect(await getShiftAlias(db, loser.id)).toBeUndefined()
})

it('rolls back local reconciliation if storage fails and can apply the same ACK on retry', async () => {
  const db = openStore()
  const draft = newOrder({ type: 'takeaway', cashierName: loser.cashierName, deviceId: 'B', shiftId: loser.id })
  await db.shifts.add(loser)
  await db.orders.add(draft)
  await enqueue(db, 'shift.upsert', loser.id, opening, 'open-id')
  await kvSet(db, PULL_CURSOR_KEY, { scope: 'cashier:cash', at })
  const api = { ...supabaseApi, applyMutation: async () => openAck }
  const storageFailure = () => { throw new Error('Storage interrupted') }
  db.shifts.hook('deleting', storageFailure)

  expect(await flushOutbox(db, api, 'token', () => 0)).toMatchObject({ failed: 1, sent: 0 })
  expect(await getShiftAlias(db, loser.id)).toBeUndefined()
  expect(await db.shifts.get(loser.id)).toEqual(loser)
  expect(await db.orders.get(draft.id)).toEqual(draft)
  expect(await db.outbox.toArray()).toMatchObject([{ mutationId: 'open-id', payload: opening }])
  expect(await kvGet(db, PULL_CURSOR_KEY)).toEqual({ scope: 'cashier:cash', at })

  db.shifts.hook('deleting').unsubscribe(storageFailure)
  expect(await flushOutbox(db, api, 'token', () => 2_000)).toMatchObject({ sent: 1, needsFullPull: true })
  expect(await db.orders.get(draft.id)).toMatchObject({ shiftId: canonical.id })
  expect(await db.shifts.get(loser.id)).toBeUndefined()
  expect(await db.outbox.count()).toBe(0)
})

it('recovers a ghost after an old client consumed the ACK and ignores unrelated aliases', async () => {
  const db = openStore()
  const draft = { ...newOrder({ type: 'takeaway', cashierName: loser.cashierName, deviceId: 'B', shiftId: loser.id }), dirty: true }
  await db.shifts.add({ ...loser, status: 'closed', notes: closing.notes, closedAt, countedCash: closing.countedCash })
  await db.orders.add(draft)
  const pull = {
    staff: { id: 'cash', name: 'Касса', role: 'cashier' as const }, server_time: closedAt,
    shifts: [{ id: canonical.id, status: 'open', opened_at: at, cashier_name: canonical.cashierName, initial_cash: canonical.initialCash }],
    orders: [], menu: [], categories: [], tables: [],
    shift_aliases: [
      { id: loser.id, canonical_shift_id: canonical.id, has_close_attempt: true },
      { id: 'other-till-shift', canonical_shift_id: canonical.id, has_close_attempt: true },
    ],
  }
  await applyPull(db, pull, true)
  expect(await db.orders.get(draft.id)).toEqual({ ...draft, shiftId: canonical.id })
  expect(await db.shifts.get(loser.id)).toBeUndefined()
  expect(await db.shifts.get(canonical.id)).toMatchObject({ initialCash: canonical.initialCash, status: 'open' })
  const [{ id, alias }] = await listShiftAliasNotices(db)
  expect(id).toBe(loser.id)
  expect(alias).toMatchObject({ canonicalId: canonical.id, opening: { dismissed: false }, closing: { dismissed: false } })
  expect(await getShiftAlias(db, 'other-till-shift')).toBeUndefined()

  await dismissShiftAliasNotice(db, id, alias)
  await applyPull(db, pull)
  expect(await listShiftAliasNotices(db)).toEqual([])
})

it('preserves the local closing count and queue when a pull only confirms the opening alias', async () => {
  const db = openStore()
  await db.shifts.add({ ...loser, status: 'closed', closedAt, notes: closing.notes, countedCash: closing.countedCash })
  await enqueue(db, 'shift.upsert', loser.id, closing, 'close-id')
  const pull = {
    staff: { id: 'cash', name: 'Касса', role: 'cashier' as const }, server_time: closedAt,
    shifts: [], orders: [], menu: [], categories: [], tables: [],
    shift_aliases: [{ id: loser.id, canonical_shift_id: canonical.id }],
  }
  await applyPull(db, { ...pull, staff: { ...pull.staff, role: 'kitchen' } }, true)
  expect(await db.shifts.get(loser.id)).toMatchObject({ countedCash: closing.countedCash })
  expect(await listShiftAliasNotices(db)).toEqual([])

  await applyPull(db, pull)
  expect(await db.shifts.get(loser.id)).toBeUndefined()
  expect(await getShiftAlias(db, loser.id)).toMatchObject({
    canonicalId: canonical.id,
    unconfirmedClose: { countedCash: closing.countedCash, closedAt, notes: closing.notes, dismissed: false },
  })
  expect((await getShiftAlias(db, loser.id))?.closing).toBeUndefined()
  expect(await db.outbox.toArray()).toMatchObject([{ mutationId: 'close-id', payload: closing }])
})

it('fetches the canonical shift when an incremental pull only contains its alias', async () => {
  const db = openStore()
  const staff = { id: 'cash', name: 'Касса', role: 'cashier' as const }
  await saveSession(db, { token: 'token', staff, expiresAt: '2099-01-01T00:00:00Z' })
  await kvSet(db, PULL_CURSOR_KEY, { scope: 'cashier:cash', at })
  await db.shifts.add(loser)
  const delta = {
    staff, server_time: closedAt, shifts: [], orders: [], menu: [], categories: [], tables: [],
    shift_aliases: [{ id: loser.id, canonical_shift_id: canonical.id }],
  }
  const pull = vi.fn<Api['pull']>().mockResolvedValueOnce(delta).mockResolvedValueOnce({
    ...delta, shifts: [{ id: canonical.id, status: 'open', opened_at: at, initial_cash: canonical.initialCash }],
  })
  const engine = new SyncEngine(db, { ...supabaseApi, pull }, true)
  const sync = vi.spyOn(engine, 'sync')
  await engine.sync()
  await sync.mock.results[1]?.value
  expect(pull.mock.calls).toEqual([['token', at], ['token', null]])
  expect(await db.shifts.get(loser.id)).toBeUndefined()
  expect(await db.shifts.get(canonical.id)).toMatchObject({ initialCash: canonical.initialCash, status: 'open' })
})

it.each(['queued payment metadata', 'a matching cached payment from an older client'])(
  'waits for the selected drawer opening using %s when the wire payload names the original drawer',
  async (source) => {
    const db = openStore()
    const prior: Shift = {
      ...canonical, id: 'A', source: 'pos', status: 'closed',
      openedAt: '2026-11-29T11:00:00Z', closedAt: '2026-11-29T12:30:00Z',
    }
    await db.shifts.bulkPut([prior, { ...loser, source: 'pos' }])
    const order = {
      ...newOrder({ type: 'takeaway', cashierName: loser.cashierName, deviceId: 'B', shiftId: prior.id }),
      number: '042', total: 40_000,
    }
    await db.orders.add(order)
    await enqueue(db, 'shift.upsert', loser.id, opening, 'open-id')
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(at))
    await pay(db, order, 'cash', 40_000)
    const payment = await db.outbox.where('entityId').equals(order.id).first()
    expect(payment).toMatchObject({ paymentShiftId: loser.id, payload: { shiftId: prior.id, paymentStatus: 'paid' } })
    if (source.includes('older')) await db.outbox.update(payment!.seq!, { paymentShiftId: undefined })
    const applyMutation = vi.fn<Api['applyMutation']>()
      .mockRejectedValueOnce(new ServerError('Opening blocked temporarily', true))
      .mockResolvedValueOnce(openAck)
      .mockResolvedValueOnce(accepted)
    const api = { ...supabaseApi, applyMutation }

    expect(await flushOutbox(db, api, 'token', () => 0)).toMatchObject({ sent: 0, failed: 1 })
    expect(await flushOutbox(db, api, 'token', () => 1_000)).toMatchObject({ sent: 0 })
    expect(applyMutation).toHaveBeenCalledExactlyOnceWith('token', 'open-id', 'shift.upsert', opening)

    expect(await flushOutbox(db, api, 'token', () => 2_000)).toMatchObject({ sent: 2 })
    expect(applyMutation.mock.calls.slice(1)).toEqual([
      ['token', 'open-id', 'shift.upsert', opening],
      ['token', payment!.mutationId, 'order.upsert', payment!.payload],
    ])
    expect(await db.orders.get(order.id)).toMatchObject({ shiftId: canonical.id, paymentStatus: 'paid' })
    expect(await db.outbox.count()).toBe(0)
  },
)
