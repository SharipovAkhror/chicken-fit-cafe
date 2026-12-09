import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ServerError, supabaseApi, type PullResult } from '@/data/api'
import { LocalDb } from '@/data/local-db'
import { operatorDiagnostics, operatorSyncStatus, recordOperatorEvents } from '@/data/operator-reliability'
import { enqueue } from '@/data/outbox'
import { saveSession } from '@/data/session'
import { SyncEngine, type SyncState } from '@/data/sync'

const staff = { id: 'staff-for-test', name: 'Private staff name', role: 'cashier' as const }
const empty = (): PullResult => ({
  staff, server_time: new Date().toISOString(), orders: [], shifts: [], menu: [], categories: [], tables: [],
})
const ready: SyncState = {
  configured: true, online: true, syncing: false, pending: 0, blocked: 0,
  lastSyncAt: '2026-12-07T00:00:00.000Z', lastError: null, sessionExpired: false,
}
let db: LocalDb

beforeEach(async () => {
  db = new LocalDb(crypto.randomUUID())
  vi.stubGlobal('navigator', { onLine: true })
  await saveSession(db, { token: 'private-token', staff, expiresAt: new Date(Date.now() + 60_000).toISOString() })
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await db.delete()
})

it('distinguishes network, backend, sign-in, pending and payment review states', () => {
  expect(operatorSyncStatus({ ...ready, online: false, pending: 2 }).label).toBe('Офлайн · в очереди 2')
  expect(operatorSyncStatus({ ...ready, lastError: 'raw-error' }).label).toBe('Сервер недоступен')
  expect(operatorSyncStatus({ ...ready, sessionExpired: true, lastError: 'raw-error' }).label).toBe('Нужен вход')
  expect(operatorSyncStatus({ ...ready, pending: 2 }).label).toBe('Отправка · 2')
  expect(operatorSyncStatus({ ...ready, checkingConnection: true }).label).toBe('Проверяем связь')
  expect(operatorSyncStatus({ ...ready, pending: 2, blocked: 1, blockedPayments: 1 }).label).toBe('Сверьте оплату')
  expect(operatorSyncStatus(ready).label).toBe('Синхронизировано')
})

it('records actual transitions without publishing server errors, session or order details', async () => {
  const pull = vi.fn()
    .mockRejectedValueOnce(new Error('server-secret'))
    .mockResolvedValueOnce(empty())
    .mockRejectedValueOnce(new ServerError('private-auth-response', false, 'unauthorized'))
  const engine = new SyncEngine(db, { ...supabaseApi, pull }, true)
  vi.stubGlobal('navigator', { onLine: false })
  await engine.sync()
  expect(pull).not.toHaveBeenCalled()
  vi.stubGlobal('navigator', { onLine: true })
  await engine.sync()
  expect(operatorSyncStatus(engine.getState()).label).toBe('Сервер недоступен')
  await engine.sync()
  expect(operatorSyncStatus(engine.getState()).label).toBe('Синхронизировано')
  await engine.sync()
  expect(operatorSyncStatus(engine.getState()).label).toBe('Нужен вход')
  const diagnostics = await operatorDiagnostics(db, engine.getState())
  expect(diagnostics.events.map((entry) => entry.kind)).toEqual([
    'offline', 'server_unavailable', 'server_answered', 'sign_in_required',
  ])
  expect(JSON.stringify(diagnostics)).not.toMatch(/server-secret|private-auth-response|private-token|Private staff name/)
})

it('retains deferred payments across restart and prevents a stale acknowledgement from clearing a newer event', async () => {
  const applyMutation = vi.fn().mockResolvedValue({ duplicate: false, result: { ignored: 'payment_shift_closed', status: null } })
  const api = { ...supabaseApi, pull: async () => empty(), applyMutation }
  const engine = new SyncEngine(db, api, true)
  const first = 'first-private-mutation'
  const second = 'second-private-mutation'
  await enqueue(db, 'order.upsert', 'private-order', { paymentStatus: 'paid', number: 'private-order-number' }, first)
  await engine.sync()
  expect(engine.getState().paymentReview).toEqual({ lastMutation: first, count: 1 })
  expect(await db.outbox.count()).toBe(0)
  await enqueue(db, 'order.upsert', 'next-order', { paymentStatus: 'paid' }, second)
  await engine.sync()
  await engine.acknowledgePaymentReview(first)
  const restarted = new SyncEngine(db, api, true)
  await restarted.refreshCounts()
  expect(restarted.getState().paymentReview).toEqual({ lastMutation: second, count: 2 })
  expect(operatorSyncStatus(restarted.getState()).label).toBe('Сверьте оплату')
  await restarted.acknowledgePaymentReview(second)
  expect(restarted.getState().paymentReview).toBeUndefined()
  expect(JSON.stringify(await operatorDiagnostics(db, restarted.getState()))).not.toMatch(/private-order|private-mutation/)
})

it('retains a bounded journal and whitelists fields on export', async () => {
  const state = { ...ready, pending: 4, customerPhone: 'private-phone', amount: 123456 }
  await recordOperatorEvents(db, Array.from({ length: 70 }, () => 'offline' as const), state)
  const result = await operatorDiagnostics(db, state)
  expect(result.events).toHaveLength(64)
  expect(result.events[0]).toEqual({
    at: expect.stringMatching(/T\d\d:\d\d:00\.000Z$/), kind: 'offline', pending: 4,
    blocked: 0, pendingPayments: 0, blockedPayments: 0,
  })
  expect(JSON.stringify(result)).not.toMatch(/private-phone|customerPhone|123456|amount/)
})

it('shows payments held by a blocked shift or earlier order change without applying them', async () => {
  const applyMutation = vi.fn().mockResolvedValue({ duplicate: false, result: {} })
  const engine = new SyncEngine(db, { ...supabaseApi, applyMutation, pull: async () => empty() }, true)
  await enqueue(db, 'shift.upsert', 'shift-with-error', { status: 'open' }, 'shift-mutation')
  await enqueue(db, 'order.upsert', 'order-with-error', {}, 'order-mutation')
  await db.outbox.toCollection().modify({ blocked: true })
  await enqueue(db, 'order.upsert', 'checkout-waiting-for-drawer', { paymentStatus: 'paid' },
    'drawer-payment', undefined, 'shift-with-error')
  await enqueue(db, 'order.upsert', 'order-with-error', { paymentStatus: 'paid' }, 'next-order-mutation')
  await enqueue(db, 'order.upsert', 'independent-order', { paymentStatus: 'paid' }, 'independent-payment')
  await engine.refreshCounts()
  expect(engine.getState()).toMatchObject({ pendingPayments: 1, blockedPayments: 2 })
  await engine.sync()
  expect(applyMutation).toHaveBeenCalledExactlyOnceWith('private-token', 'independent-payment', 'order.upsert', { paymentStatus: 'paid' })
  expect(engine.getState()).toMatchObject({ pendingPayments: 0, blockedPayments: 2 })
})
