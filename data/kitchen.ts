import type { CartItem } from '@/domain/cart'
import { isKitchenVisible, type Order } from '@/domain/order'
import { kvGet, kvSet, type LocalDb } from './local-db'
import { orderFromRow } from './mappers'

type KitchenLine = Pick<CartItem, 'id' | 'name' | 'qty' | 'weightKg' | 'notes' | 'garnishMix' | 'isKitchen'>
export type KitchenTicket = Pick<Order, 'id' | 'number' | 'type' | 'tableId' | 'status' | 'paymentStatus' | 'createdAt' | 'kitchenSentAt'> & {
  items: KitchenLine[]
}

const keyFor = (staffId: string) => `kitchenTickets:${staffId}`

export const readKitchenTickets = (db: LocalDb, staffId: string) => kvGet<KitchenTicket[]>(db, keyFor(staffId))
export const writeKitchenTickets = (db: LocalDb, staffId: string, tickets: KitchenTicket[]) => kvSet(db, keyFor(staffId), tickets)

export async function applyKitchenTickets(db: LocalDb, staffId: string, rows: Record<string, unknown>[], pending: Set<string>, full: boolean) {
  const prior = await readKitchenTickets(db, staffId) ?? []
  const tickets = new Map(prior.filter((ticket) => !full || pending.has(ticket.id)).map((ticket) => [ticket.id, ticket]))
  for (const row of rows) {
    const { id, number, type, tableId, status, paymentStatus, createdAt, kitchenSentAt, items } = orderFromRow(row)
    if (pending.has(id)) continue
    const lines = items.filter((item) => item.isKitchen).map(({ id, name, qty, weightKg, notes, garnishMix, isKitchen }) =>
      ({ id, name, qty, weightKg, notes, garnishMix, isKitchen }))
    const ticket = { id, number, type, tableId, status, paymentStatus, createdAt, kitchenSentAt, items: lines }
    if (lines.length && isKitchenVisible(ticket)) tickets.set(id, ticket)
    else tickets.delete(id)
  }
  if (full || rows.length) await writeKitchenTickets(db, staffId, [...tickets.values()])
}
