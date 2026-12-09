/**
 * Синхронизация: outbox -> сервер, затем pull изменений.
 * Триггеры: локальная запись (debounce), broadcast-сигнал cf-sync, polling 15 с, online, возврат на вкладку.
 * Заказы с неотправленными мутациями не перезаписываются данными сервера.
 */
import type { Api } from './api'
import { ServerError } from './api'
import { applyKitchenTickets } from './kitchen'
import { categoryFromRow, menuFromRow, orderFromRow, shiftFromRow, tableFromRow } from './mappers'
import { flushOutbox, mutationEntityIds, paymentQueueCounts } from './outbox'
import { deliveryInboxKey, kvGet, kvSet, PULL_CURSOR_KEY, type LocalDb } from './local-db'
import { loadSession, saveSession } from './session'
import { applyShiftAliases } from './shift-aliases'
import { connectionState, PAYMENT_REVIEW_KEY, recordOperatorEvents, type EventKind, type PaymentReview } from './operator-reliability'

export type SyncState = {
  configured: boolean
  online: boolean
  syncing: boolean
  pending: number
  blocked: number
  pendingPayments?: number
  blockedPayments?: number
  paymentReview?: PaymentReview
  checkingConnection?: boolean
  lastSyncAt: string | null
  lastError: string | null
  orderConflict?: string
  sessionExpired: boolean
}

export async function applyPull(db: LocalDb, data: Awaited<ReturnType<Api['pull']>>, full = false): Promise<boolean> {
  const kitchen = data.staff.role === 'kitchen'
  const updateKitchen = kitchen && (full || data.orders.length > 0)
  const updateTill = !kitchen && Boolean(data.orders.length || data.shifts.length || data.menu.length || data.categories.length || data.shift_aliases?.length)
  const updateDelivery = !kitchen && data.delivery_handoffs !== undefined
  if (!updateKitchen && !updateTill && !updateDelivery && !data.tables.length) return false

  return db.transaction('rw', [db.orders, db.shifts, db.menu, db.categories, db.diningTables, db.outbox, db.kv], async () => {
    const outbox = await db.outbox.toArray()
    const pending = new Set(outbox.filter((row) => !row.catalogDraft).flatMap(mutationEntityIds))
    if (updateKitchen) await applyKitchenTickets(db, data.staff.id, data.orders, pending, full)
    if (updateDelivery) {
      const key = deliveryInboxKey(data.staff.id)
      const previous = await kvGet(db, key)
      if (JSON.stringify(previous) !== JSON.stringify(data.delivery_handoffs)) await kvSet(db, key, data.delivery_handoffs)
    }
    let needsFullPull = false
    if (updateTill) {
      const recoveredAlias = data.shift_aliases?.length ? await applyShiftAliases(db, data.shift_aliases) : false
      needsFullPull = recoveredAlias && !full
      if (needsFullPull) await db.kv.delete(PULL_CURSOR_KEY)
      const orders = data.orders.filter((row) => !pending.has(String(row.id))).map(orderFromRow)
      if (orders.length) {
        const stored = await db.orders.bulkGet(orders.map((order) => order.id))
        const changed = orders.filter((order, index) => {
          const local = stored[index]
          if (local?.dirty) return false // несохранённые правки корзины на этом устройстве
          // Перекрытие курсора повторно приносит уже сохранённые версии.
          return !local || local.updatedAt !== order.updatedAt || JSON.stringify(local) !== JSON.stringify(order)
        })
        if (changed.length) await db.orders.bulkPut(changed)
      }
      const shifts = data.shifts.filter((row) => !pending.has(String(row.id))).map(shiftFromRow)
      const menu = data.menu.filter((row) => !pending.has(String(row.id))).map(menuFromRow)
      if (shifts.length) await db.shifts.bulkPut(shifts)
      if (menu.length) await db.menu.bulkPut(menu)
      if (data.categories.length) await db.categories.bulkPut(data.categories.map(categoryFromRow))
    }
    // пока изменение столов не дошло до сервера, локальный список не перетираем
    if (data.tables.length && !outbox.some((row) => row.kind === 'table.upsert')) {
      const stored = new Map((await db.diningTables.toArray()).map((table) => [table.id, table]))
      const changed = []
      for (const row of data.tables) {
        const table = tableFromRow(row)
        const local = stored.get(table.id)
        stored.delete(table.id)
        if (!local || local.label !== table.label || local.zone !== table.zone ||
          local.seats !== table.seats || local.sortOrder !== table.sortOrder) changed.push(table)
      }
      if (stored.size) await db.diningTables.bulkDelete([...stored.keys()])
      if (changed.length) await db.diningTables.bulkPut(changed)
    }
    return needsFullPull
  })
}

export class SyncEngine {
  state: SyncState
  private listeners = new Set<() => void>()
  private timer: ReturnType<typeof setInterval> | null = null
  private debounce: ReturnType<typeof setTimeout> | null = null
  private running: Promise<void> | null = null
  private again = false
  private unsub: (() => void) | null = null
  private cleanup: Array<() => void> = []

  constructor(private db: LocalDb, private api: Api, configured: boolean, private pollMs = 15_000) {
    this.state = {
      configured,
      online: typeof navigator === 'undefined' ? true : navigator.onLine,
      syncing: false, pending: 0, blocked: 0, lastSyncAt: null, lastError: null, sessionExpired: false,
    }
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => void this.listeners.delete(fn)
  }
  getState = () => this.state
  dismissOrderConflict = () => this.set({ orderConflict: undefined })
  acknowledgePaymentReview = async (review: string) => {
    await this.db.transaction('rw', this.db.kv, async () => {
      if ((await kvGet<PaymentReview>(this.db, PAYMENT_REVIEW_KEY))?.lastMutation === review) await this.db.kv.delete(PAYMENT_REVIEW_KEY)
    })
    await this.refreshCounts()
    if (!this.state.paymentReview) this.dismissOrderConflict()
  }

  private record(kinds: EventKind[]) {
    if (this.state.configured && kinds.length) {
      void recordOperatorEvents(this.db, kinds, this.state).catch(() => {})
    }
  }

  private set(p: Partial<SyncState>) {
    const previous = this.state
    this.state = { ...previous, ...p }
    const connection = connectionState(this.state)
    const events: EventKind[] = []
    if (connection !== connectionState(previous)) {
      if (connection === 'offline') events.push('offline')
      if (connection === 'server') events.push('server_unavailable')
      if (connection === 'auth') events.push('sign_in_required')
      if (connection === 'available' && p.lastSyncAt) events.push('server_answered')
    }
    if (!previous.blocked && this.state.blocked) events.push('queue_blocked')
    if (!previous.blockedPayments && this.state.blockedPayments) events.push('payment_blocked')
    if (this.state.paymentReview?.lastMutation !== previous.paymentReview?.lastMutation) {
      if (this.state.paymentReview) events.push('payment_review')
      else events.push('payment_reviewed')
    }
    this.record(events)
    this.listeners.forEach((l) => l())
  }

  start() {
    if (this.timer || !this.state.configured) return
    this.timer = setInterval(() => void this.sync(), this.pollMs)
    if (typeof window !== 'undefined') {
      const on = () => { this.set({ online: true, checkingConnection: true }); void this.sync() }
      const off = () => this.set({ online: false, checkingConnection: false })
      const vis = () => { if (document.visibilityState === 'visible') void this.sync() }
      window.addEventListener('online', on)
      window.addEventListener('offline', off)
      document.addEventListener('visibilitychange', vis)
      this.cleanup.push(() => window.removeEventListener('online', on), () => window.removeEventListener('offline', off),
        () => document.removeEventListener('visibilitychange', vis))
    }
    try {
      this.unsub = this.api.subscribe(() => this.scheduleSync(200))
    } catch {
      /* realtime недоступен — работаем на polling */
    }
    void this.sync()
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    if (this.debounce) clearTimeout(this.debounce)
    this.timer = null
    this.debounce = null
    this.unsub?.()
    this.unsub = null
    this.cleanup.forEach((c) => c())
    this.cleanup = []
  }

  /** вызвать после локальной записи */
  kick(delay = 300) {
    this.scheduleSync(delay)
    void this.refreshCounts()
  }

  private scheduleSync(delay: number) {
    if (this.debounce) clearTimeout(this.debounce)
    this.debounce = setTimeout(() => {
      this.debounce = null
      void this.sync()
    }, delay)
  }

  async refreshCounts() {
    const [all, paymentReview] = await this.db.transaction('r', this.db.outbox, this.db.kv, () =>
      Promise.all([this.db.outbox.orderBy('seq').toArray(), kvGet<PaymentReview>(this.db, PAYMENT_REVIEW_KEY)]))
    this.set({
      pending: all.length, blocked: all.filter((r) => r.blocked).length,
      ...paymentQueueCounts(all), paymentReview,
    })
  }

  sync(): Promise<void> {
    if (this.running) {
      this.again = true
      return this.running
    }
    this.running = this.syncAcrossTabs().finally(() => {
      this.running = null
      if (this.again) {
        this.again = false
        void this.sync()
      }
    })
    return this.running
  }

  private async syncAcrossTabs(): Promise<void> {
    if (!this.state.configured) return
    if (typeof navigator !== 'undefined' && navigator.locks) {
      await navigator.locks.request(`chickenfit-sync:${this.db.name}`, { ifAvailable: true }, async (lock) => {
        if (lock) await this.doSync()
        else await this.refreshCounts()
      })
      return
    }
    await this.doSync()
  }

  private async doSync() {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.set({ online: false })
      await this.refreshCounts()
      return
    }
    const session = await loadSession(this.db)
    if (!session) {
      await this.refreshCounts()
      return
    }
    // Предстоящая отправка очереди и pull покрывают уже запланированный запрос.
    if (this.debounce) clearTimeout(this.debounce)
    this.debounce = null
    this.set({ syncing: true })
    try {
      const fr = await flushOutbox(this.db, this.api, session.token, undefined, session.staff.role === 'kitchen')
      if (fr.orderConflict) this.set({ orderConflict: fr.orderConflict })
      if (fr.stoppedBy === 'unauthorized') throw new ServerError('unauthorized', false, 'unauthorized')
      // Один полный pull после обновления возвращает серверное состояние меню
      // на устройства, где могла остаться отменённая автосверка старой кассы.
      const scope = `${session.staff.role}:${session.staff.id}`
      const cursor = await kvGet<{ scope: string; at: string }>(this.db, PULL_CURSOR_KEY)
      const since = !fr.needsFullPull && cursor?.scope === scope ? cursor.at : null
      const data = await this.api.pull(session.token, since)
      if ((await loadSession(this.db))?.token !== session.token) return
      const needsFullPull = await applyPull(this.db, data, since === null)
      // запас 5 с на расхождение часов/транзакций; дубли при pull безвредны
      if (needsFullPull) this.again = true
      else await kvSet(this.db, PULL_CURSOR_KEY, { scope, at: new Date(new Date(data.server_time).getTime() - 5000).toISOString() })
      this.set({ online: true, checkingConnection: false, lastSyncAt: new Date().toISOString(),
        lastError: fr.stoppedBy === 'network' ? 'Не удалось отправить операции на сервер' : null, sessionExpired: false })
    } catch (e) {
      const err = e as ServerError
      if (err.code === 'unauthorized') {
        const expired = await this.db.transaction('rw', this.db.kv, async () => {
          if ((await loadSession(this.db))?.token !== session.token) return false
          await saveSession(this.db, null)
          return true
        })
        if (expired) this.set({ sessionExpired: true, checkingConnection: false, lastError: 'Сессия истекла — войдите по PIN' })
      } else {
        this.set({ checkingConnection: false, lastError: err.message || 'Ошибка синхронизации',
          online: typeof navigator === 'undefined' || navigator.onLine })
      }
    } finally {
      await this.refreshCounts()
      this.set({ syncing: false })
    }
  }
}
