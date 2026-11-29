'use client'

import { useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { Cloud, RefreshCw } from 'lucide-react'
import type { MutationKind } from '@/data/local-db'
import { mutationEntityIds, retryBlocked } from '@/data/outbox'
import { getEngine, useRuntime, useSyncState } from '@/features/app/runtime'
import styles from './DataHealth.module.css'

type Area = 'Заказы и кухня' | 'Каталог' | 'Смены' | 'Столы'
const AREA: Record<MutationKind, Area> = {
  'order.upsert': 'Заказы и кухня', 'order.set_status': 'Заказы и кухня', 'order.cancel': 'Заказы и кухня',
  'order.merge': 'Заказы и кухня', 'legacy.order': 'Заказы и кухня',
  'menu.upsert': 'Каталог', 'legacy.menu': 'Каталог',
  'shift.upsert': 'Смены', 'legacy.shift': 'Смены',
  'table.upsert': 'Столы',
}
const time = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Asia/Samarkand', dateStyle: 'short', timeStyle: 'medium' })

export function DataHealth() {
  const { db } = useRuntime()
  const sync = useSyncState()
  const [checking, setChecking] = useState(false)
  const [checked, setChecked] = useState('')
  const summary = useLiveQuery(() => db.transaction('r', [db.orders, db.outbox], async () => {
    const queue = await db.outbox.toArray()
    const related = new Set(queue.flatMap(mutationEntityIds))
    const drafts = await db.orders.filter((order) => !!order.dirty && !related.has(order.id)).count()
    const areas = new Map<Area, { waiting: number; blocked: number }>()
    for (const row of queue) {
      const area = AREA[row.kind]
      const counts = areas.get(area) ?? { waiting: 0, blocked: 0 }
      if (row.blocked) counts.blocked++
      else counts.waiting++
      areas.set(area, counts)
    }
    return { drafts, areas, pending: queue.length, blocked: queue.filter((row) => row.blocked).length }
  }), [db])

  async function checkConnection(retry = false) {
    setChecking(true)
    setChecked('')
    const engine = getEngine()
    const previous = engine.getState().lastSyncAt
    try {
      if (retry) await retryBlocked(db)
      await engine.sync()
      const state = engine.getState()
      if (state.lastError || !state.lastSyncAt) setChecked('Ответ сервера пока не подтверждён.')
      else if (state.lastSyncAt === previous) setChecked('Проверка уже выполняется. Посмотрите время последнего ответа.')
      else setChecked('Ответ сервера получен.')
    } catch {
      setChecked('Проверка связи не завершилась. Повторите попытку.')
    } finally { setChecking(false) }
  }

  return (
    <section className="panel grid gap-4 p-4" aria-labelledby="s-sync">
      <div className={styles.head}>
        <h2 id="s-sync" className="section-title"><Cloud size={20} aria-hidden />Обмен с сервером</h2>
        <button type="button" className="btn" disabled={!sync.configured || sync.syncing || checking} onClick={() => void checkConnection()}>
          <RefreshCw size={18} aria-hidden />{checking ? 'Проверяем…' : 'Проверить связь'}
        </button>
      </div>
      <p>{!sync.configured ? 'Сервер не настроен.' : !sync.online || sync.lastError ? 'Связь с сервером не подтверждена.' : sync.lastSyncAt ? 'Сервер доступен.' : 'Ожидаем связь с сервером.'}</p>
      <p className="muted">{sync.lastSyncAt ? `Последний ответ сервера по Самарканду · ${time.format(new Date(sync.lastSyncAt))}` : 'Ответ сервера в этом сеансе пока не получен.'}</p>
      {process.env.NEXT_PUBLIC_CHICKENFIT_PREVIEW_REVISION && <small className="muted">Тестовая сборка {process.env.NEXT_PUBLIC_CHICKENFIT_PREVIEW_REVISION}</small>}
      {checked && <p role="status" className="muted">{checked}</p>}
      {summary && <>
        <dl className={styles.stats}>
          <div><dt>Ждут отправки</dt><dd>{summary.pending - summary.blocked}</dd></div>
          <div><dt>Требуют проверки</dt><dd>{summary.blocked}</dd></div>
          <div><dt>Черновики на устройстве</dt><dd>{summary.drafts}</dd></div>
        </dl>
        {summary.areas.size > 0 && <table className="data">
          <thead><tr><th>Раздел</th><th className="num">Ждут</th><th className="num">Проверить</th></tr></thead>
          <tbody>{[...summary.areas].map(([area, counts]) => (
            <tr key={area}><th scope="row">{area}</th><td className="num">{counts.waiting}</td><td className="num">{counts.blocked}</td></tr>
          ))}</tbody>
        </table>}
        {summary.blocked > 0 && <div className="banner banner-warn flex flex-wrap items-center gap-2">
          <p className="flex-1">Скачайте резервную копию перед исправлением записей. После исправления повторите отправку.</p>
          <button type="button" className="btn" disabled={!sync.configured || sync.syncing || checking} onClick={() => void checkConnection(true)}>Повторить отправку</button>
        </div>}
      </>}
    </section>
  )
}
