'use client'

import { useEffect, useRef, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { Bell, BellOff, Truck } from 'lucide-react'
import { rpc, type DeliveryHandoff } from '@/data/api'
import { deliveryInboxKey, kvGet } from '@/data/local-db'
import { formatUZS } from '@/domain/money'
import type { Order } from '@/domain/order'
import { getEngine, useRuntime, useSyncState } from '@/features/app/runtime'
import { Modal } from './common'
import { useNow } from './Insights'
import styles from './DeliveryDesk.module.css'

const NO_DELIVERIES: DeliveryHandoff[] = []
const localTime = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Asia/Samarkand', hour: '2-digit', minute: '2-digit' })

export function useDeliveryHandoffs(enabled = true) {
  const { db, session } = useRuntime()
  const staffId = session?.staff.id
  return useLiveQuery(
    () => enabled && staffId ? kvGet<DeliveryHandoff[]>(db, deliveryInboxKey(staffId)) : undefined,
    [db, enabled, staffId],
  )
}

function ring(audio: AudioContext) {
  if (audio.state !== 'running') return
  for (const [i, frequency] of [554, 740].entries()) {
    const time = audio.currentTime + i * 0.18
    const tone = audio.createOscillator()
    const volume = audio.createGain()
    tone.frequency.value = frequency
    volume.gain.setValueAtTime(0, time)
    volume.gain.linearRampToValueAtTime(0.11, time + 0.02)
    volume.gain.linearRampToValueAtTime(0, time + 0.16)
    tone.connect(volume).connect(audio.destination)
    tone.start(time)
    tone.stop(time + 0.17)
  }
}

type Accept = { accepted_at: string; accepted_by: string } | { error: 'changed' | 'cancelled' | 'not_found' | 'same_device' }

export function DeliveryDesk({ onOpenOrder }: { onOpenOrder?: (order: Order) => void }) {
  const { db, session } = useRuntime()
  const { online } = useSyncState()
  const deliveries = useDeliveryHandoffs()
  const pending = deliveries?.filter((row) => !row.sent_from_here && !row.accepted_at && !row.cancelled) ?? NO_DELIVERIES
  const ids = pending.map((row) => row.order_id).join(',')
  const orders = useLiveQuery(() => ids ? db.orders.bulkGet(ids.split(',')) : [], [db, ids]) ?? []
  const [open, setOpen] = useState(false)
  const [sound, setSound] = useState(false)
  const [accepting, setAccepting] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null)
  const audio = useRef<AudioContext | null>(null)
  const now = useNow(15000)
  const late = pending.some((row) => now - Date.parse(row.sent_at) >= 90_000)

  useEffect(() => {
    if (!sound || !ids || !audio.current) return
    const player = audio.current
    ring(player)
    const repeat = window.setInterval(() => ring(player), 60_000)
    return () => window.clearInterval(repeat)
  }, [ids, sound])
  useEffect(() => () => { if (audio.current) void audio.current.close() }, [])

  if (!deliveries || !session) return null

  async function toggleSound() {
    if (sound) { setSound(false); return }
    try {
      audio.current ??= new AudioContext()
      await audio.current.resume()
      if (audio.current.state !== 'running') throw new Error('audio_suspended')
      setSound(true)
      if (!ids) ring(audio.current)
    } catch {
      setNotice({ text: 'Браузер не включил звук. Входящие доставки по-прежнему видны на экране.', error: true })
    }
  }

  async function accept(row: DeliveryHandoff) {
    if (!session || accepting) return
    setAccepting(row.order_id)
    setNotice(null)
    try {
      const response = await rpc<Accept>('pos_delivery_accept', {
        p_token: session.token, p_order_id: row.order_id, p_order_version: row.order_version,
      })
      if ('error' in response) {
        setNotice({ text: response.error === 'changed'
          ? 'Заказ изменился. Проверьте обновлённые данные и примите его снова.'
          : 'Этот заказ больше нельзя принять. Обновляем список.', error: true })
      } else {
        setNotice({ text: `Заказ №${row.number} принял ${response.accepted_by} в ${localTime.format(new Date(response.accepted_at))}.` })
      }
      await getEngine().sync()
    } catch {
      setNotice({ text: 'Касса не получила подтверждение сервера. Повторите приём после восстановления связи.', error: true })
    } finally {
      setAccepting(null)
    }
  }

  return (
    <>
      <button className={`btn ${styles.trigger}`} data-pending={pending.length > 0 || undefined} data-late={late || undefined}
        onClick={() => { setNotice(null); setOpen(true) }} aria-label={pending.length ? `Доставки к приёму: ${pending.length}` : 'Входящие доставки'}>
        <Truck size={20} aria-hidden />
        <span>{pending.length ? `К приёму · ${pending.length}` : 'Доставки'}</span>
      </button>
      <span className="sr-only" role="status">{pending.length > 0 ? `Доставок к приёму: ${pending.length}` : ''}</span>
      {open && <Modal title="Входящие доставки" onClose={() => setOpen(false)} width={600}>
        <div className={styles.inbox}>
          <button className="btn" aria-pressed={sound} onClick={() => void toggleSound()}>
            {sound ? <Bell size={18} aria-hidden /> : <BellOff size={18} aria-hidden />}
            {sound ? 'Звук включён' : 'Включить звук доставок'}
          </button>
          {!online && <p role="status" className="banner banner-warn">Нет связи с сервером. Показан последний полученный список.</p>}
          {notice && <p role={notice.error ? 'alert' : 'status'} className={notice.error ? 'banner banner-warn' : 'banner banner-success'}>{notice.text}</p>}
          {pending.length === 0 ? <p className="muted">Все доставки приняты.</p> : (
            <ul className={styles.list}>
              {pending.map((row) => {
                const order = orders.find((item) => item?.id === row.order_id)
                const canReview = order?.serverVersion === row.order_version && !order.dirty
                const minutes = Math.max(0, Math.floor((now - Date.parse(row.sent_at)) / 60_000))
                return <li key={row.order_id} className={styles.entry}>
                  <div className={styles.entryTop}>
                    <strong>Доставка №{row.number}</strong><strong>{formatUZS(row.total)} сум</strong>
                  </div>
                  <p className="muted">{row.sent_by} · {minutes < 1 ? 'Только что' : `ждёт ${minutes} мин`}</p>
                  {order && <p>{order.deliveryAddress}</p>}
                  {order?.items.length ? <p className="muted">{order.items.slice(0, 3).map((item) => item.name).join(', ')}{order.items.length > 3 ? ` и ещё ${order.items.length - 3}` : ''}</p> : null}
                  {!canReview && <p className="muted">Ждём последнюю версию заказа.</p>}
                  <div className={styles.entryActions}>
                    {order && onOpenOrder && <button className="btn" onClick={() => { setOpen(false); onOpenOrder(order) }}>Открыть заказ</button>}
                    <button className="btn btn-primary" disabled={!online || !canReview || accepting !== null}
                      onClick={() => void accept(row)} aria-label={`Принять доставку №${row.number}`}>
                      {accepting === row.order_id ? 'Подтверждаем…' : 'Принять'}
                    </button>
                  </div>
                </li>
              })}
            </ul>
          )}
        </div>
      </Modal>}
    </>
  )
}
