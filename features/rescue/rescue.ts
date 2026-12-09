/**
 * Оркестратор спасения данных v1.
 *  1) captureAndStore — сразу при открытии приложения (до PIN): снимок -> IndexedDB, persist().
 *  2) uploadPending — сырой снимок на сервер (rescue_store_snapshot, без PIN).
 *  3) enqueueImport — после входа: разбор -> мутации legacy.* в outbox (идемпотентно).
 *  4) verifyImport — сверка по дням с сервером (rescue_verify), отчёт сохраняется на сервере.
 * Legacy-ключи localStorage НИКОГДА не изменяются и не удаляются.
 */
import { uuidv5 } from '@/domain/ids'
import type { Api } from '@/data/api'
import type { LocalDb, RescueRow } from '@/data/local-db'
import { enqueue } from '@/data/outbox'
import { businessDate, type Order } from '@/domain/order'
import { captureSnapshot, type ReadonlyStorage } from './snapshot'
import { parseLegacy, type ParseReport } from './parse'
import { LEGACY_KEYS } from './legacy-keys'

type BaseMenu = Parameters<typeof parseLegacy>[1] extends infer O ? (O extends { baseMenu?: infer M } ? M : never) : never

export async function captureAndStore(db: LocalDb, storage: ReadonlyStorage, deviceId: string): Promise<RescueRow | null> {
  const snapshot = await captureSnapshot(storage, { deviceId })
  if (!snapshot) return null
  const row = await db.transaction('rw', db.rescue, async () => {
    const existing = await db.rescue.get(snapshot.sha256)
    if (existing) return existing
    const next: RescueRow = { sha256: snapshot.sha256, capturedAt: snapshot.capturedAt, snapshot }
    await db.rescue.add(next)
    return next
  })
  if (typeof navigator !== 'undefined') void navigator.storage?.persist?.().catch(() => {})
  return row
}

export async function uploadPending(db: LocalDb, api: Api): Promise<{ uploaded: number; errors: string[] }> {
  const rows = await db.rescue.filter((r) => !r.uploadedAt).toArray()
  const errors: string[] = []
  let uploaded = 0
  for (const r of rows) {
    try {
      await api.storeSnapshot(r.snapshot)
      await db.rescue.update(r.sha256, { uploadedAt: new Date().toISOString(), uploadError: null })
      uploaded++
    } catch (e) {
      const msg = (e as Error).message
      errors.push(msg)
      await db.rescue.update(r.sha256, { uploadError: msg })
    }
  }
  return { uploaded, errors }
}

/** Мутации детерминированы по legacy-id: повторный запуск (и другой снимок тех же данных) не создаёт дублей. */
const mid = (kind: string, legacyId: string) => uuidv5(`cf:rescue:${kind}:${legacyId}`)

export async function enqueueImport(
  db: LocalDb,
  sha256: string,
  opts: { baseMenu?: BaseMenu; deviceId: string; now?: Date },
): Promise<ParseReport> {
  const row = await db.rescue.get(sha256)
  if (!row) throw new Error('snapshot not found')
  const parsed = await parseLegacy(row.snapshot.keys, { baseMenu: opts.baseMenu, deviceId: opts.deviceId, now: opts.now })
  const shifts = await Promise.all(parsed.shifts.map(async (s) => ({ row: s, mutationId: await mid('shift', s.legacyId) })))
  const menu = await Promise.all(parsed.menu.filter((m) => m.nameRu && !m.isDeleted && parsed.deviceMenuIds.has(m.id)).map(async (m) => ({
    row: m, mutationId: await mid('menu', `${m.id}:${sha256}`),
  })))
  const orders = await Promise.all(parsed.orders.map(async (o) => ({ row: o, mutationId: await mid('order', o.legacyId) })))

  // локальная копия — чтобы история и открытые столы были видны сразу, даже без сети
  const now = new Date().toISOString()
  await db.transaction('rw', [db.orders, db.shifts, db.menu, db.outbox, db.rescue], async () => {
    // Смены ставим в очередь раньше заказов, которые на них ссылаются.
    for (const { row: s, mutationId } of shifts) await enqueue(db, 'legacy.shift', s.id, s, mutationId)
    for (const { row: m, mutationId } of menu) await enqueue(db, 'legacy.menu', m.id, { ...m, available: false, needsReview: true }, mutationId)
    for (const { row: o, mutationId } of orders) await enqueue(db, 'legacy.order', o.id, o, mutationId)
    for (const o of parsed.orders) {
      if (await db.orders.get(o.id)) continue
      await db.orders.put({ ...(o as unknown as Order), updatedAt: now, source: 'legacy_rescue' })
    }
    for (const s of parsed.shifts) {
      if (await db.shifts.get(s.id)) continue
      await db.shifts.put({
        id: s.id, number: s.number, cashierName: s.cashierName, openedAt: s.openedAt, closedAt: s.closedAt,
        initialCash: s.initialCash, countedCash: s.countedCash, status: s.status, notes: s.notes, source: 'legacy_rescue',
      })
    }
    for (const { row: m } of menu) {
      if (!m.nameRu || await db.menu.get(m.id)) continue
      await db.menu.put({
        id: m.id, categoryId: m.categoryId ?? null, nameRu: m.nameRu, price: m.price ?? 0, available: false,
        isDeleted: false, isKitchen: m.isKitchen ?? null, unit: 'portion', sortOrder: m.sortOrder ?? 0,
        needsReview: true, imageUrl: m.imageUrl, weight: m.weight, kcal: m.kcal,
      })
    }
    await db.rescue.update(sha256, { enqueuedAt: now, report: parsed.report })
  })
  return parsed.report
}

export type VerifyDiff = Array<{ day: string; local: { count: number; total: number }; server: { count: number; total: number } | null }>

/** Сводка дня и проверка идентичности чеков дают разные доказательства. */
export async function verifyImport(db: LocalDb, api: Api, token: string, sha256: string) {
  const row = await db.rescue.get(sha256)
  const report = row?.report as ParseReport | undefined
  if (!row || !report) throw new Error('import not enqueued')
  const pendingLegacy = await db.outbox.filter((r) => r.kind.startsWith('legacy.')).count()
  const server = await api.rescueVerify(token)
  const diff: VerifyDiff = []
  for (const [day, local] of Object.entries(report.byDay)) {
    const s = server.orders_by_day[day] ?? null
    if (!s || s.count < local.count || s.total < local.total) diff.push({ day, local, server: s })
  }
  let receipts: Awaited<ReturnType<Api['rescueVerifyReceipts']>> | undefined
  if (pendingLegacy === 0) {
    const { orders } = await parseLegacy(row.snapshot.keys, { now: new Date(row.enqueuedAt ?? row.capturedAt) })
    const expected = orders.map((o) => ({
      id: o.id, legacy_id: o.legacyId, total: o.total, payment_status: o.paymentStatus,
      paid_day: o.paidAt && !o.dataQuality.includes('payment_date_inferred') ? businessDate(o.paidAt) : null,
    }))
    receipts = { checked: 0, missing: 0, conflicting: 0 }
    for (let start = 0; start < expected.length; start += 200) {
      const batch = expected.slice(start, start + 200)
      const saved = await api.rescueVerifyReceipts(token, batch)
      if (saved.checked !== batch.length || !Number.isInteger(saved.missing) || !Number.isInteger(saved.conflicting)
        || saved.missing < 0 || saved.conflicting < 0 || saved.missing + saved.conflicting > saved.checked) {
        throw new Error('Неполный результат проверки чеков')
      }
      receipts.checked += saved.checked
      receipts.missing += saved.missing
      receipts.conflicting += saved.conflicting
    }
  }
  const receiptKeys = [LEGACY_KEYS.orders, LEGACY_KEYS.outboxOrders, LEGACY_KEYS.tableDrafts]
  const brokenReceiptSource = report.errors.some((error) => receiptKeys.some((key) => error.startsWith(key + ':')))
  const ok = !!receipts && receipts.missing === 0 && receipts.conflicting === 0 && diff.length === 0 && !brokenReceiptSource
  const verify = { ok, receipts, pendingLegacy, diff, serverOrders: server.orders, serverShifts: server.shifts, at: new Date().toISOString() }
  await db.rescue.update(sha256, { verify, verifiedAt: ok ? verify.at : null })
  if (ok) {
    try {
      await api.saveRescueReport(token, sha256, { ...report, verify })
    } catch {
      /* отчёт локально всё равно есть */
    }
  }
  return verify
}
