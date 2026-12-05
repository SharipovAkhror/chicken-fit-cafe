/**
 * Очередь изменений (outbox). Каждая запись — идемпотентная мутация с mutationId (UUID):
 * повторная отправка безопасна (сервер помнит applied_mutations). Ничего не выбрасывается:
 * постоянные ошибки помечаются blocked и показываются пользователю.
 */
import { uuidv4 } from '@/domain/ids'
import type { Api } from './api'
import { ServerError } from './api'
import type { LocalDb, MutationKind, OutboxRow } from './local-db'
import { acknowledgeShiftAlias, resolveShiftId } from './shift-aliases'

export async function enqueue(
  db: LocalDb,
  kind: MutationKind,
  entityId: string,
  payload: Record<string, unknown>,
  mutationId: string = uuidv4(),
  createdAt: string = new Date().toISOString(),
  paymentShiftId?: string,
): Promise<boolean> {
  const exists = await db.outbox.where('mutationId').equals(mutationId).count()
  if (exists) return false
  await db.outbox.add({ mutationId, kind, entityId, payload, createdAt, attempts: 0, nextAttemptAt: 0,
    ...(paymentShiftId ? { paymentShiftId } : {}) })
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
  const blockedOpenings = new Set<string>()
  for (const row of rows) {
    const entities = mutationEntityIds(row)
    const opening = row.kind === 'shift.upsert' && row.payload.status === 'open'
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
    const shiftId = row.payload.shiftId
    let paymentShiftId = row.paymentShiftId
    if (!paymentShiftId && blockedOpenings.size && row.kind === 'order.upsert' &&
        row.payload.paymentStatus === 'paid' && typeof row.payload.paidAt === 'string') {
      const local = await db.orders.get(row.entityId)
      if (local?.paymentStatus === 'paid' && local.paidAt === row.payload.paidAt) paymentShiftId = local.shiftId ?? undefined
    }
    const waitingForOpening = (row.kind === 'order.upsert' || row.kind === 'order.merge') &&
      ((typeof shiftId === 'string' && blockedOpenings.has(shiftId)) || (!!paymentShiftId && blockedOpenings.has(paymentShiftId)))
    if (row.blocked || row.nextAttemptAt > now() || waitingForOpening || entities.some((entity) => blockedEntities.has(entity))) {
      for (const entity of entities) blockedEntities.add(entity)
      if (opening) blockedOpenings.add(row.entityId)
      if (row.blocked) res.blocked++
      continue
    }
    try {
      const { duplicate, result } = await api.applyMutation(token, row.mutationId, row.kind, row.payload)
      const rejection = result && typeof result === 'object' && 'ignored' in result ? result : undefined
      if (row.kind === 'shift.upsert' && (rejection?.ignored === 'shift_open_conflict' || rejection?.ignored === 'shift_alias_close')) {
        const phase = rejection.ignored === 'shift_open_conflict' ? 'opening' : 'closing'
        const id = 'id' in rejection ? rejection.id : undefined
        const canonical = 'canonical_shift_id' in rejection ? rejection.canonical_shift_id : undefined
        if (id !== row.entityId || row.payload.id !== id || row.payload.status !== (phase === 'opening' ? 'open' : 'closed') ||
            typeof canonical !== 'string' || !canonical || canonical === id) {
          throw new ServerError('Invalid shift conflict acknowledgement', true)
        }
        const cash = phase === 'opening' && 'initial_cash' in rejection ? rejection.initial_cash
          : 'counted_cash' in rejection ? rejection.counted_cash : undefined
        await acknowledgeShiftAlias(db, row, canonical, phase, typeof cash === 'number' && Number.isSafeInteger(cash) && cash >= 0 ? cash : undefined)
      } else if (row.kind === 'order.upsert' && rejection?.ignored === 'payment_shift_closed' &&
          'status' in rejection && rejection.status === null) {
        // The server has no order to return in the next pull. Keep the cart as a recoverable draft.
        await db.transaction('rw', db.orders, db.outbox, db.kv, async () => {
          const local = await db.orders.get(row.entityId)
          if (local?.paymentStatus === 'paid' && local.paidAt === row.payload.paidAt) {
            await db.orders.update(row.entityId, {
              status: 'open', paymentStatus: 'unpaid', paidAt: null, paymentMethod: null, kitchenSentAt: null,
              cashReceived: null, changeAmount: null, dirty: true,
              shiftId: typeof shiftId === 'string' ? await resolveShiftId(db, shiftId) : null,
            })
          }
          await db.outbox.delete(row.seq!)
        })
      } else {
        await db.outbox.delete(row.seq!)
      }
      if (duplicate || (result && typeof result === 'object' && ('skipped' in result || 'ignored' in result || 'already' in result))) {
        res.needsFullPull = true
      }
      if (rejection) {
        const { ignored } = rejection
        const orderNumber = typeof row.payload.number === 'string' ? ` №${row.payload.number}` : ''
        if (row.kind === 'order.merge' && ignored === 'merge_conflict') {
          res.orderConflict = `Заказы изменились. Объединение не выполнено. Проверьте счёт${orderNumber}.`
        } else if (row.kind === 'order.cancel' && (ignored === 'stale_cancel' || ignored === 'refund_required')) {
          res.orderConflict = 'Заказ успели возобновить. Отмена отклонена. Откройте заказ и проверьте оплату.'
        } else if (row.kind === 'order.upsert' && row.payload.deliveryHandoff === true) {
          res.orderConflict = `Доставка${orderNumber} не передана. Заказ изменился на другой кассе. Откройте его заново.`
        } else if (row.kind === 'order.upsert' && ignored === 'reopen_shift_closed') {
          res.orderConflict = `Оплата заказа${orderNumber} не принята. Исходная смена закрыта. Сверьте расчёт.`
        } else if (row.kind === 'order.upsert' && ignored === 'payment_shift_closed') {
          res.orderConflict = `Оплата заказа${orderNumber} не записана: на момент расчёта смена была закрыта. Сверьте расчёт перед повторной оплатой.`
        } else if (row.kind === 'shift.upsert' && ignored === 'shift_count_conflict') {
          res.orderConflict = 'По этой смене уже записана другая сумма наличных. Проверьте итог смены.'
        } else if (row.kind === 'shift.upsert' && ignored === 'shift_close_before_payment') {
          res.orderConflict = 'refund_count' in rejection && Number(rejection.refund_count) > 0
            ? 'Смена осталась открытой. После пересчёта записали возврат наличных. Обновите X-отчёт и пересчитайте кассу.'
            : 'Сервер оставил смену открытой. После времени закрытия поступила оплата. Обновите X-отчёт и пересчитайте наличные.'
        } else if (row.kind === 'order.upsert' && row.payload.paymentStatus === 'paid' &&
                   (ignored === 'already_paid' || ignored === 'cancelled' || ignored === 'stale_payment')) {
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
      if (opening) blockedOpenings.add(row.entityId)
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
