import { kvGet, kvSet, type LocalDb, type OutboxRow } from './local-db'
import type { SyncState } from './sync'

const JOURNAL_KEY = 'operator-reliability:v1'
export const PAYMENT_REVIEW_KEY = 'operator-payment-review:v1'
const JOURNAL_LIMIT = 64
export type PaymentReview = { lastMutation: string; count: number }

const EVENT_KINDS = [
  'offline', 'server_unavailable', 'server_answered', 'sign_in_required',
  'queue_blocked', 'payment_blocked', 'payment_review', 'payment_reviewed',
] as const
export type EventKind = typeof EVENT_KINDS[number]

export function isQueuedPayment(row: Pick<OutboxRow, 'kind' | 'payload'>): boolean {
  return row.kind === 'order.upsert' && row.payload.paymentStatus === 'paid'
}

export async function flagPaymentReview(db: LocalDb, mutationId: string): Promise<void> {
  const previous = await kvGet<PaymentReview>(db, PAYMENT_REVIEW_KEY)
  await kvSet(db, PAYMENT_REVIEW_KEY, { lastMutation: mutationId, count: (previous?.count ?? 0) + 1 })
}

export function connectionState(state: SyncState) {
  if (!state.configured) return 'local'
  if (state.sessionExpired) return 'auth'
  if (!state.online) return 'offline'
  if (state.lastError) return 'server'
  if (!state.lastSyncAt || state.checkingConnection) return 'checking'
  return 'available'
}

export function operatorSyncStatus(state: SyncState): {
  label: string
  tone: 'success' | 'info' | 'warning' | 'danger'
  action?: string
} {
  const connection = connectionState(state)
  if (connection === 'local') return { label: 'Только локально', tone: 'warning' }
  if (connection === 'auth') return { label: 'Нужен вход', tone: 'warning', action: 'Подключите интернет и войдите по PIN, чтобы отправить сохранённые операции.' }
  if (state.paymentReview || state.blockedPayments) {
    return { label: 'Сверьте оплату', tone: 'danger', action: 'Перед повторным расчётом сверьте заказ, чек и оплату на терминале.' }
  }
  if (state.orderConflict) return { label: 'Нужна сверка', tone: 'danger' }
  const queued = state.pending ? ` · в очереди ${state.pending}` : ''
  if (connection === 'offline') {
    return { label: `Офлайн${queued}`, tone: 'warning', action: 'Подключите интернет. Сохранённые операции ждут отправки.' }
  }
  if (connection === 'server') {
    return { label: `Сервер недоступен${queued}`, tone: 'warning', action: 'Оставьте кассу открытой и проверьте связь. Операции остаются на устройстве.' }
  }
  if (state.blocked > 0) {
    return { label: `Нужна проверка · ${state.blocked}`, tone: 'danger', action: 'Откройте «Настройки» → «Обмен с сервером» и проверьте очередь.' }
  }
  if (state.pending || state.syncing) {
    return { label: `Отправка${state.pending ? ` · ${state.pending}` : ''}`, tone: 'info' }
  }
  if (connection === 'checking') return { label: 'Проверяем связь', tone: 'info' }
  return { label: 'Синхронизировано', tone: 'success' }
}

type QueueCounts = Pick<SyncState, 'pending' | 'blocked' | 'pendingPayments' | 'blockedPayments'>
type JournalEvent = { at: string; kind: EventKind } & Required<QueueCounts>

const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0

const minute = (at: number) => new Date(Math.floor(at / 60_000) * 60_000).toISOString()
const queueCounts = (state: QueueCounts) => ({
  pending: count(state.pending), blocked: count(state.blocked),
  pendingPayments: count(state.pendingPayments), blockedPayments: count(state.blockedPayments),
})

function journalEvent(kind: EventKind, state: QueueCounts, now = Date.now()): JournalEvent {
  return { at: minute(now), kind, ...queueCounts(state) }
}

function validEvents(value: unknown): JournalEvent[] {
  if (!Array.isArray(value)) return []
  return value.slice(-JOURNAL_LIMIT).flatMap((event) => {
    if (!event || !EVENT_KINDS.includes(event.kind) || typeof event.at !== 'string') return []
    const at = Date.parse(event.at)
    return Number.isFinite(at) ? [journalEvent(event.kind, event, at)] : []
  })
}

export async function recordOperatorEvents(db: LocalDb, kinds: EventKind[], state: QueueCounts): Promise<void> {
  if (!kinds.length) return
  await db.transaction('rw', db.kv, async () => {
    const history = validEvents(await kvGet(db, JOURNAL_KEY))
    await kvSet(db, JOURNAL_KEY, [...history, ...kinds.map((kind) => journalEvent(kind, state))].slice(-JOURNAL_LIMIT))
  })
}

export async function operatorDiagnostics(db: LocalDb, state: QueueCounts) {
  return {
    format: 'chickenfit-diagnostics/1',
    exportedAt: minute(Date.now()),
    queue: queueCounts(state),
    events: validEvents(await kvGet(db, JOURNAL_KEY)),
  }
}
