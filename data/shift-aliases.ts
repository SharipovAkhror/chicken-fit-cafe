import type { ShiftAliasRow } from './api'
import { kvGet, kvSet, PULL_CURSOR_KEY, type LocalDb, type OutboxRow } from './local-db'

const prefix = 'shiftAlias:'
type DrawerNotice = { dismissed: boolean; cash?: number }
export type ShiftAlias = {
  canonicalId: string
  opening?: DrawerNotice
  closing?: DrawerNotice
  unconfirmedClose?: { countedCash: number; closedAt?: string | null; notes?: string | null; dismissed: boolean }
}
type Phase = 'opening' | 'closing'

export function getShiftAlias(db: LocalDb, id: string): Promise<ShiftAlias | undefined> {
  return kvGet(db, prefix + id)
}

export async function resolveShiftId(db: LocalDb, id: string): Promise<string> {
  return (await getShiftAlias(db, id))?.canonicalId ?? id
}

async function rebindShift(db: LocalDb, id: string, canonicalId: string) {
  await db.orders.where('shiftId').equals(id).modify({ shiftId: canonicalId })
  await db.shifts.delete(id)
}

export async function acknowledgeShiftAlias(db: LocalDb, row: OutboxRow, canonicalId: string, phase: Phase, cash?: number) {
  await db.transaction('rw', db.shifts, db.orders, db.outbox, db.kv, async () => {
    const pending = await db.outbox.get(row.seq!)
    if (pending?.mutationId !== row.mutationId) return
    const alias = await getShiftAlias(db, row.entityId)
    if (alias && alias.canonicalId !== canonicalId) throw new Error('Shift alias changed')
    const previous = alias?.[phase]
    const notice = cash == null || cash === previous?.cash ? previous ?? { dismissed: false } : { dismissed: false, cash }
    await kvSet(db, prefix + row.entityId, { ...alias, canonicalId, [phase]: notice })
    await rebindShift(db, row.entityId, canonicalId)
    // Keep the full pull pending if the next request fails or this tab closes.
    await db.kv.delete(PULL_CURSOR_KEY)
    await db.outbox.delete(row.seq!)
  })
}

/** Recover caches whose earlier client received the ACK before IDB could apply the alias. */
export async function applyShiftAliases(db: LocalDb, rows: ShiftAliasRow[]) {
  const aliases = rows.filter(({ id, canonical_shift_id }) =>
    typeof id === 'string' && !!id && typeof canonical_shift_id === 'string' && !!canonical_shift_id && id !== canonical_shift_id)
  const [stored, shifts] = await Promise.all([
    db.kv.bulkGet(aliases.map(({ id }) => prefix + id)),
    db.shifts.bulkGet(aliases.map(({ id }) => id)),
  ])
  let recovered = false
  for (const [index, { id, canonical_shift_id: canonicalId, has_close_attempt }] of aliases.entries()) {
    const previous = stored[index]?.value as ShiftAlias | undefined
    if (previous && previous.canonicalId !== canonicalId) continue
    const ghost = shifts[index]
    if (!previous && !ghost && !await db.orders.where('shiftId').equals(id).count()) continue
    const opening = previous?.opening ?? { dismissed: false }
    const closing = previous?.closing ?? (has_close_attempt ? { dismissed: false } : undefined)
    // An old cache can have a counted close without a matching ACK. Preserve the count locally.
    const unconfirmedClose = previous?.unconfirmedClose ?? (ghost?.status === 'closed' && ghost.countedCash != null
      ? { countedCash: ghost.countedCash, closedAt: ghost.closedAt, notes: ghost.notes, dismissed: false }
      : undefined)
    if (opening !== previous?.opening || closing !== previous?.closing || unconfirmedClose !== previous?.unconfirmedClose) {
      await kvSet(db, prefix + id, { canonicalId, opening, closing, unconfirmedClose })
    }
    if (!previous || ghost) {
      await rebindShift(db, id, canonicalId)
      recovered = true
    }
  }
  return recovered
}

export async function listShiftAliasNotices(db: LocalDb) {
  const rows = await db.kv.where('key').startsWith(prefix).toArray()
  return rows.map(({ key, value }) => ({ id: key.slice(prefix.length), alias: value as ShiftAlias }))
    .filter(({ alias }) => (alias.opening && !alias.opening.dismissed) || (alias.closing && !alias.closing.dismissed)
      || (!alias.closing && alias.unconfirmedClose && !alias.unconfirmedClose.dismissed))
}

export async function dismissShiftAliasNotice(db: LocalDb, id: string, seen: ShiftAlias) {
  await db.transaction('rw', db.kv, async () => {
    const current = await getShiftAlias(db, id)
    if (!current) return
    await kvSet(db, prefix + id, {
      ...current,
      opening: seen.opening ? { ...current.opening, dismissed: true } : current.opening,
      closing: seen.closing ? { ...current.closing, dismissed: true } : current.closing,
      ...(seen.unconfirmedClose && current.unconfirmedClose ? { unconfirmedClose: { ...current.unconfirmedClose, dismissed: true } } : {}),
    })
  })
}
