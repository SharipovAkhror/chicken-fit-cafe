/** JSON-бэкап устройства: legacy-снимки + данные v2. Работает без сети и без PIN. */
import { uuidv5 } from '@/domain/ids'
import type { CategoryRow, LocalDb, MenuItemRow, MutationKind, OutboxRow } from '@/data/local-db'
import { getDeviceId } from '@/data/local-db'
import { enqueue, isObsoleteMenuReconciliation } from '@/data/outbox'
import { orderToPayload, shiftToPayload } from '@/data/mappers'
import type { Order, Shift } from '@/domain/order'
import type { LegacySnapshot } from './snapshot'

export type BackupFile = {
  format: 'chickenfit-backup/1'
  exportedAt: string
  deviceId: string
  legacySnapshots: LegacySnapshot[]
  v2: { orders: Order[]; shifts: Shift[]; outbox: OutboxRow[]; menu?: MenuItemRow[]; categories?: CategoryRow[] }
}

export async function buildBackup(db: LocalDb): Promise<BackupFile> {
  const deviceId = await getDeviceId(db)
  return db.transaction('r', [db.rescue, db.orders, db.shifts, db.outbox, db.menu, db.categories], async () => ({
    format: 'chickenfit-backup/1',
    exportedAt: new Date().toISOString(),
    deviceId,
    legacySnapshots: (await db.rescue.toArray()).map((r) => r.snapshot),
    v2: {
      orders: await db.orders.toArray(), shifts: await db.shifts.toArray(), outbox: await db.outbox.toArray(),
      menu: await db.menu.toArray(), categories: await db.categories.toArray(),
    },
  }))
}

export function downloadJson(data: unknown, filename: string) {
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

export const backupFilename = (d = new Date()) =>
  `chickenfit-backup-${new Date(d.getTime() + 5 * 3600_000).toISOString().slice(0, 16).replace(/[:T]/g, '-')}.json`

const replayKinds = new Set<MutationKind>(['order.upsert', 'order.set_status', 'order.cancel', 'order.merge', 'shift.upsert', 'menu.upsert', 'table.upsert'])
const uuidPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i
const time = (date: unknown): date is string => typeof date === 'string' && Number.isFinite(Date.parse(date))
const records = <T>(rows: T[] | undefined): T[] => {
  if (!Array.isArray(rows) && rows !== undefined) throw new Error('Повреждённый файл бэкапа')
  return Array.isArray(rows) ? rows : []
}

/**
 * Возвращаем неотправленные операции с прежними id. Историю без очереди
 * дополняем только недостающими записями, в том числе на сервере.
 */
export async function restoreBackup(db: LocalDb, file: unknown) {
  const f = file as BackupFile
  if (!f || f.format !== 'chickenfit-backup/1') throw new Error('Это не файл бэкапа ChickenFit')
  const snapshots = records(f.legacySnapshots).filter((s) => s && /^[\da-f]{64}$/i.test(s.sha256) && time(s.capturedAt) && s.keys && typeof s.keys === 'object')
  const shifts = records(f.v2?.shifts).filter((s) => s && uuidPattern.test(s.id) && time(s.openedAt) && (!s.source || s.source === 'pos'))
  const orders = records(f.v2?.orders).filter((o) => o && uuidPattern.test(o.id) && time(o.createdAt) && time(o.updatedAt)
    && Array.isArray(o.items) && (!o.source || o.source === 'pos'))
  const archivedQueue = records(f.v2?.outbox)
  const legacyMenuIds = new Set(archivedQueue.filter((o) => o?.kind === 'legacy.menu').map((o) => o.entityId))
  const menu = records(f.v2?.menu).filter((m) => m && typeof m.id === 'string' && typeof m.nameRu === 'string'
    && typeof m.price === 'number' && typeof m.unit === 'string' && !legacyMenuIds.has(m.id))
  const categories = new Map(records(f.v2?.categories).filter((c) => c && typeof c.id === 'string' && typeof c.titleRu === 'string').map((c) => [c.id, c]))
  const cutoff = Date.now() - 59 * 86_400_000 // сервер хранит idempotency keys 60 дней после записи
  const isCatalogDraft = (o: OutboxRow) => o.kind === 'menu.upsert'
    && o.catalogDraft?.item?.id === o.entityId && typeof o.catalogDraft.categoryTitle === 'string'
  const queue = archivedQueue.filter((o) => o && replayKinds.has(o.kind) && uuidPattern.test(o.mutationId)
    && typeof o.entityId === 'string' && o.payload && o.payload.id === o.entityId && !isObsoleteMenuReconciliation(o)
    && time(o.createdAt) && (Date.parse(o.createdAt) >= cutoff || isCatalogDraft(o)))
  const originalSaves = new Set(queue.map((o) => `${o.kind}:${o.entityId}`))
  const [shiftIds, orderIds, menuIds] = await Promise.all([
    Promise.all(shifts.map((s) => uuidv5(`cf:restore:shift:${s.id}`))),
    Promise.all(orders.map((o) => uuidv5(`cf:restore:order:${o.id}`))),
    Promise.all(menu.map((m) => uuidv5(`cf:restore:menu:${m.id}`))),
  ])

  return db.transaction('rw', [db.rescue, db.shifts, db.orders, db.menu, db.categories, db.outbox], async () => {
    const result = { snapshots: snapshots.map((s) => s.sha256), orders: 0, shifts: 0, menu: 0, queued: 0 }
    for (const s of snapshots) {
      if (!(await db.rescue.get(s.sha256))) await db.rescue.add({ sha256: s.sha256, capturedAt: s.capturedAt, snapshot: s })
    }
    for (const [index, s] of shifts.entries()) {
      if (await db.shifts.get(s.id)) continue
      await db.shifts.put(s)
      if (!originalSaves.has(`shift.upsert:${s.id}`)) {
        await enqueue(db, 'shift.upsert', s.id, { ...shiftToPayload(s), _backupRestore: true }, shiftIds[index])
      }
      result.shifts++
    }
    for (const o of queue) {
      const paymentShiftId = o.kind === 'order.upsert' && o.payload.paymentStatus === 'paid' && o.paymentShiftId &&
        uuidPattern.test(o.paymentShiftId) ? o.paymentShiftId : undefined
      const draft = isCatalogDraft(o) ? o.catalogDraft : undefined
      if (await enqueue(db, o.kind, o.entityId, o.payload, o.mutationId, o.createdAt, paymentShiftId, draft)) {
        if (draft && (o.attempts > 0 || o.blocked)) {
          await db.outbox.where('mutationId').equals(o.mutationId).modify({
            attempts: Number.isSafeInteger(o.attempts) && o.attempts > 0 ? o.attempts : 0,
            blocked: o.blocked === true, catalogRejected: o.catalogRejected === true,
            lastError: typeof o.lastError === 'string' ? o.lastError : null,
          })
        }
        result.queued++
      }
    }
    for (const [index, o] of orders.entries()) {
      if (await db.orders.get(o.id)) continue
      await db.orders.put({ ...o, dirty: !o.number })
      if (o.number && !originalSaves.has(`order.upsert:${o.id}`)) {
        await enqueue(db, 'order.upsert', o.id, orderToPayload(o, { _backupRestore: true }), orderIds[index])
      }
      result.orders++
    }
    for (const [index, m] of menu.entries()) {
      if (await db.menu.get(m.id)) continue
      const pending = originalSaves.has(`menu.upsert:${m.id}`)
      if (!pending && m.isDeleted) continue
      const restored = pending ? m : { ...m, available: false, needsReview: true }
      await db.menu.put(restored)
      const category = categories.get(m.categoryId ?? '')
      if (category && !(await db.categories.get(category.id))) await db.categories.put(category)
      if (!pending) {
        await enqueue(db, 'menu.upsert', m.id, { ...restored, categoryTitle: category?.titleRu, _backupRestore: true }, menuIds[index])
      }
      result.menu++
    }
    return result
  })
}
