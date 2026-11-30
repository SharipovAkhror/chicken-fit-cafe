/**
 * Очередь изменений (outbox). Каждая запись — идемпотентная мутация с mutationId (UUID):
 * повторная отправка безопасна (сервер помнит applied_mutations). Ничего не выбрасывается:
 * постоянные ошибки помечаются blocked и показываются пользователю.
 */
import { uuidv4 } from '@/domain/ids'
import type { Api } from './api'
import { ServerError } from './api'
import type { LocalDb, MutationKind, OutboxRow } from './local-db'

export async function enqueue(
  db: LocalDb,
  kind: MutationKind,
  entityId: string,
  payload: Record<string, unknown>,
  mutationId: string = uuidv4(),
  createdAt: string = new Date().toISOString(),
): Promise<boolean> {
  const exists = await db.outbox.where('mutationId').equals(mutationId).count()
  if (exists) return false
  await db.outbox.add({ mutationId, kind, entityId, payload, createdAt, attempts: 0, nextAttemptAt: 0 })
  return true
}

export const backoffMs = (attempts: number): number => Math.min(60_000, 1000 * 2 ** Math.min(attempts, 6))

export function mutationEntityIds(row: Pick<OutboxRow, 'kind' | 'entityId' | 'payload'>): string[] {
  return row.kind === 'order.merge' && typeof row.payload.sourceId === 'string'
    ? [row.entityId, row.payload.sourceId]
    : [row.entityId]
}

export async function hasPendingMerge(db: LocalDb, id: string): Promise<boolean> {
  return (await db.outbox.filter((row) => row.kind === 'order.merge' && mutationEntityIds(row).includes(id)).count()) > 0
}

export function isObsoleteMenuReconciliation(row: Pick<OutboxRow, 'kind' | 'payload'>): boolean {
  const p = row.payload
  return row.kind === 'menu.upsert' && typeof p.id === 'string'
    && p.needsReview === true && p.available === false && Object.keys(p).length === 3
}

export type FlushResult = {
  sent: number; failed: number; blocked: number; needsFullPull?: boolean; orderConflict?: string
  stoppedBy?: 'network' | 'unauthorized'
}

export async function flushOutbox(db: LocalDb, api: Api, token: string, now = () => Date.now(), kitchenOnly = false): Promise<FlushResult> {
  const res: FlushResult = { sent: 0, failed: 0, blocked: 0 }
  const rows = await db.outbox.orderBy('seq').toArray()
  const blockedEntities = new Set<string>()
  for (const row of rows) {
    const entities = mutationEntityIds(row)
    if (kitchenOnly && row.kind !== 'order.set_status') {
      for (const entity of entities) blockedEntities.add(entity)
      continue
    }
    if (isObsoleteMenuReconciliation(row)) {
      await db.outbox.delete(row.seq!)
      res.needsFullPull = true
      continue
    }
    // FIFO в пределах сущности: если ранняя мутация заблокирована/ждёт — поздние по той же сущности ждут тоже
    if (row.blocked || row.nextAttemptAt > now() || entities.some((entity) => blockedEntities.has(entity))) {
      for (const entity of entities) blockedEntities.add(entity)
      if (row.blocked) res.blocked++
      continue
    }
    try {
      const { duplicate, result } = await api.applyMutation(token, row.mutationId, row.kind, row.payload)
      await db.outbox.delete(row.seq!)
      if (duplicate || (result && typeof result === 'object' && ('skipped' in result || 'ignored' in result || 'already' in result))) {
        res.needsFullPull = true
      }
      if (result && typeof result === 'object' && 'ignored' in result) {
        const orderNumber = typeof row.payload.number === 'string' ? ` №${row.payload.number}` : ''
        if (row.kind === 'order.merge' && result.ignored === 'merge_conflict') {
          res.orderConflict = `Заказы изменились. Объединение не выполнено. Проверьте счёт${orderNumber}.`
        } else if (row.kind === 'order.cancel' && (result.ignored === 'stale_cancel' || result.ignored === 'refund_required')) {
          res.orderConflict = 'Заказ успели возобновить. Отмена отклонена. Откройте заказ и проверьте оплату.'
        } else if (row.kind === 'order.upsert' && result.ignored === 'reopen_shift_closed') {
          res.orderConflict = `Оплата заказа${orderNumber} не принята. Исходная смена закрыта. Сверьте расчёт.`
        } else if (row.kind === 'order.upsert' && result.ignored === 'payment_shift_closed') {
          res.orderConflict = `Оплата заказа${orderNumber} не записана: на момент расчёта смена была закрыта. Сверьте расчёт перед повторной оплатой.`
        } else if (row.kind === 'shift.upsert' && result.ignored === 'shift_count_conflict') {
          res.orderConflict = 'По этой смене уже записана другая сумма наличных. Проверьте итог смены.'
        } else if (row.kind === 'order.upsert' && row.payload.paymentStatus === 'paid' &&
                   (result.ignored === 'already_paid' || result.ignored === 'cancelled' || result.ignored === 'stale_payment')) {
          res.orderConflict = `Сервер отклонил повторную оплату заказа${orderNumber}. Сверьте сумму и способ оплаты.`
        }
      }
      res.sent++
    } catch (e) {
      const err = e instanceof ServerError ? e : new ServerError(String((e as Error)?.message ?? e), false)
      if (err.code === 'unauthorized') {
        res.stoppedBy = 'unauthorized'
        break
      }
      const attempts = row.attempts + 1
      const permanent = err.permanent && attempts >= 3 // даём шанс: вдруг это гонка (например, смена ещё не создана)
      await db.outbox.update(row.seq!, {
        attempts,
        lastError: err.message,
        nextAttemptAt: now() + backoffMs(attempts),
        blocked: permanent,
      } satisfies Partial<OutboxRow>)
      for (const entity of entities) blockedEntities.add(entity)
      if (permanent) res.blocked++
      else res.failed++
      if (!err.permanent) {
        res.stoppedBy = 'network'
        break
      }
    }
  }
  return res
}

/** Вернуть заблокированные записи в очередь (кнопка «Повторить»). */
export async function retryBlocked(db: LocalDb): Promise<void> {
  await db.outbox.filter((r) => !!r.blocked).modify({ blocked: false, nextAttemptAt: 0, attempts: 0 })
}

export async function pendingEntityIds(db: LocalDb): Promise<Set<string>> {
  return new Set((await db.outbox.toArray()).flatMap(mutationEntityIds))
}
