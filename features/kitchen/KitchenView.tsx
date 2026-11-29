'use client'

import { useRef, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { ArrowRight, BellRing, Check, ChefHat, CircleAlert, Clock3, CookingPot, Inbox } from 'lucide-react'
import { readKitchenTickets, type KitchenTicket } from '@/data/kitchen'
import { baseName, gramsOf } from '@/domain/cart'
import { durationLabel } from '@/domain/metrics'
import { isKitchenVisible, TYPE_LABEL } from '@/domain/order'
import { useRuntime } from '@/features/app/runtime'
import { setStatus } from '@/features/pos/actions'
import { useNow } from '@/features/pos/Insights'
import { toast } from '@/features/pos/toast'
import { useActiveOrders, useTables } from '@/features/pos/useData'

const STAGES = [
  { id: 'sent', title: 'Новые', action: 'Начать готовить', next: 'cooking', icon: Inbox, actionIcon: ArrowRight, done: 'принят в работу' },
  { id: 'cooking', title: 'Готовятся', action: 'Готово', next: 'ready', icon: CookingPot, actionIcon: Check, done: 'готов к выдаче' },
  { id: 'ready', title: 'К выдаче', action: 'Выдано', next: 'served', icon: BellRing, actionIcon: Check, done: 'выдан' },
] as const
type Stage = typeof STAGES[number]
type Filter = 'all' | Stage['id']
const ticketTime = (ticket: KitchenTicket) => ticket.kitchenSentAt ?? ticket.createdAt

export function KitchenView() {
  const { db, session } = useRuntime()
  const kitchenStaffId = session?.staff.role === 'kitchen' ? session.staff.id : undefined
  const cached = useLiveQuery(() => kitchenStaffId ? readKitchenTickets(db, kitchenStaffId) : undefined, [db, kitchenStaffId])
  const orders = useActiveOrders(!kitchenStaffId)
  const tables = useTables()
  const now = useNow(15000)
  const [filter, setFilter] = useState<Filter>('all')
  const [pending, setPending] = useState<string[]>([])
  const updating = useRef(new Set<string>())
  const list = ((kitchenStaffId ? cached : orders) ?? [])
    .filter((order) => isKitchenVisible(order) && order.items.some((item) => item.isKitchen))
    .sort((first, second) => ticketTime(first).localeCompare(ticketTime(second)))
  const lanes = STAGES.map((stage) => ({ stage, tickets: list.filter((ticket) => ticket.status === stage.id) }))
  const visible = filter === 'all' ? lanes : lanes.filter(({ stage }) => stage.id === filter)

  async function advance(ticket: KitchenTicket, stage: Stage) {
    if (updating.current.has(ticket.id)) return
    updating.current.add(ticket.id)
    setPending((ids) => [...ids, ticket.id])
    try {
      const saved = await setStatus(db, ticket, stage.next, kitchenStaffId)
      if (!saved) toast('Заказ уже изменился. Проверьте текущий этап.', 'info')
      else if (filter !== 'all' || stage.id === 'ready') toast(`Заказ №${ticket.number} ${stage.done}`)
    } catch {
      toast('Статус не сохранился. Нажмите кнопку ещё раз.', 'warn')
    } finally {
      updating.current.delete(ticket.id)
      setPending((ids) => ids.filter((id) => id !== ticket.id))
    }
  }

  return (
    <div className="page kitchen-workspace">
      <div className="kitchen-filters" role="group" aria-label="Заказы по статусу">
        <button type="button" className="btn" aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>
          Все <span className="kitchen-count">{list.length}</span>
        </button>
        {lanes.map(({ stage, tickets }) => (
          <button key={stage.id} type="button" className="btn" aria-pressed={filter === stage.id} onClick={() => setFilter(stage.id)}>
            <stage.icon size={18} aria-hidden />{stage.title}<span className="kitchen-count">{tickets.length}</span>
          </button>
        ))}
      </div>
      {!list.length ? (
        <div className="kitchen-empty">
          <ChefHat size={32} aria-hidden />
          <p>Нет заказов на кухне</p>
          <span>Заказ появится здесь после отправки из кассы.</span>
        </div>
      ) : (
        <div className="kitchen-board" data-filter={filter}>
          {visible.map(({ stage, tickets }) => (
            <section key={stage.id} className="kitchen-lane" data-stage={stage.id} data-empty={!tickets.length || undefined} aria-label={stage.title}>
              <h2 className="kitchen-lane-title"><stage.icon size={20} aria-hidden />{stage.title}</h2>
              {tickets.length === 0 ? (
                <p className="kitchen-lane-empty">Нет заказов</p>
              ) : (
                <div className="kitchen-tickets">
                  {tickets.map((ticket) => {
                    const source = ticket.type === 'dine_in'
                      ? tables.find((table) => table.id === ticket.tableId)?.label ?? (ticket.tableId ? `Стол ${ticket.tableId}` : TYPE_LABEL[ticket.type])
                      : TYPE_LABEL[ticket.type]
                    const minutes = Math.max(0, Math.floor((now - Date.parse(ticketTime(ticket))) / 60000))
                    return (
                      <article key={ticket.id} className="panel kitchen-ticket" data-stage={stage.id}>
                        <header className="kitchen-ticket-head">
                          <div>
                            <h3>№{ticket.number}</h3>
                            <p>{source}{ticket.paymentStatus === 'paid' ? ' · оплачен' : ''}</p>
                          </div>
                          <span className="kitchen-ticket-time" data-late={minutes >= 15 || undefined}>
                            <Clock3 size={16} aria-hidden />{durationLabel(minutes)}
                          </span>
                        </header>
                        <ul className="kitchen-dishes">
                          {ticket.items.filter((item) => item.isKitchen).map((item, index) => (
                            <li key={`${item.id}-${index}`}>
                              <div className="kitchen-dish">
                                <span className="kitchen-quantity">{item.weightKg ? `${gramsOf(item)} г` : `${item.qty} ×`}</span>{' '}
                                <strong>{baseName(item)}</strong>
                              </div>
                              {!!item.garnishMix?.length && !item.notes && (
                                <p className="kitchen-garnish">{item.garnishMix.map((part) => `${part.ingredient} ${part.percent}%`).join(' + ')}</p>
                              )}
                              {item.notes && <p className="kitchen-note"><CircleAlert size={16} aria-hidden />{item.notes}</p>}
                            </li>
                          ))}
                        </ul>
                        <button
                          type="button"
                          className={`btn btn-lg kitchen-advance${stage.id === 'cooking' ? ' btn-primary' : ''}`}
                          disabled={pending.includes(ticket.id)}
                          onClick={() => void advance(ticket, stage)}
                        >
                          {stage.action}<stage.actionIcon size={19} aria-hidden />
                        </button>
                      </article>
                    )
                  })}
                </div>
              )}
            </section>
          ))}
        </div>
      )}
    </div>
  )
}
