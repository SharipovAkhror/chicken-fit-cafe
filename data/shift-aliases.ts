import { kvGet, kvSet, PULL_CURSOR_KEY, type LocalDb, type OutboxRow } from './local-db'

const prefix = 'shiftAlias:'
export type ShiftAlias = {
  canonicalId: string
  opening?: { dismissed: boolean }
  closing?: { dismissed: boolean }
}
type Phase = 'opening' | 'closing'

export function getShiftAlias(db: LocalDb, id: string): Promise<ShiftAlias | undefined> {
  return kvGet(db, prefix + id)
}

export async function resolveShiftId(db: LocalDb, id: string): Promise<string> {
  return (await getShiftAlias(db, id))?.canonicalId ?? id
}

export async function acknowledgeShiftAlias(db: LocalDb, row: OutboxRow, canonicalId: string, phase: Phase) {
  await db.transaction('rw', db.shifts, db.orders, db.outbox, db.kv, async () => {
    const pending = await db.outbox.get(row.seq!)
    if (pending?.mutationId !== row.mutationId) return
    const alias = await getShiftAlias(db, row.entityId)
    if (alias && alias.canonicalId !== canonicalId) throw new Error('Shift alias changed')
    await kvSet(db, prefix + row.entityId, { ...alias, canonicalId, [phase]: alias?.[phase] ?? { dismissed: false } })
    await db.orders.where('shiftId').equals(row.entityId).modify({ shiftId: canonicalId })
    await db.shifts.delete(row.entityId)
    // Keep the full pull pending if the next request fails or this tab closes.
    await db.kv.delete(PULL_CURSOR_KEY)
    await db.outbox.delete(row.seq!)
  })
}

export async function listShiftAliasNotices(db: LocalDb) {
  const rows = await db.kv.where('key').startsWith(prefix).toArray()
  return rows.map(({ key, value }) => ({ id: key.slice(prefix.length), alias: value as ShiftAlias }))
    .filter(({ alias }) => (alias.opening && !alias.opening.dismissed) || (alias.closing && !alias.closing.dismissed))
}

export async function dismissShiftAliasNotice(db: LocalDb, id: string, seen: ShiftAlias) {
  await db.transaction('rw', db.kv, async () => {
    const current = await getShiftAlias(db, id)
    if (!current) return
    await kvSet(db, prefix + id, {
      ...current,
      opening: seen.opening ? { dismissed: true } : current.opening,
      closing: seen.closing ? { dismissed: true } : current.closing,
    })
  })
}
