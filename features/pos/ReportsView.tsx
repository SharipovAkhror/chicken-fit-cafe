'use client'

import { useEffect, useState } from 'react'
import { formatUZS } from '@/domain/money'
import { businessDate } from '@/domain/order'
import { useRuntime, api, useSyncState } from '@/features/app/runtime'
import { rpc } from '@/data/api'
import styles from './ReportsView.module.css'

type Sales = {
  totals: { orders: number; revenue: number; cash: number; click: number; discounts: number; cancelled: number; unpaid_open: number; delivery?: number; other_payment?: number; unallocated?: number }
  by_day: Array<{ day: string; orders: number; revenue: number; cash: number | null; click: number | null; legacy_orders: number }>
  by_item: Array<{ id?: string; name: string; qty: number; portion_qty?: number; weight_kg?: number; net: number }>
  by_cashier: Array<{ cashier: string; orders: number; revenue: number }>
  quality: { flagged_orders: number; earliest_any_day: string | null; paid_date_inferred?: number; unallocated_orders?: number; mixed_tender_reopens?: number }
}
type Operations = {
  recorded_lines: number
  changed_prices: number
  price_checks: number
  weight: { lines: number; preset: number; manual: number; amount: number; edited: number; unknown: number }
  popular_weights: Array<{ product_id: string | null; name: string; grams: number; lines: number; orders: number }>
  catalog: { created: number; archived: number; restored: number; edited: number }
}
type Ranking = 'revenue' | 'portions' | 'weight'
const RANKINGS: Record<Ranking, { label: string; title: string; value: (item: Sales['by_item'][number]) => number }> = {
  revenue: { label: 'Выручка', title: 'Блюда по выручке', value: (item) => item.net },
  portions: { label: 'Порции', title: 'Блюда по порциям', value: (item) => item.portion_qty ?? item.qty },
  weight: { label: 'Вес', title: 'Блюда по весу', value: (item) => item.weight_kg ?? 0 },
}

const today = () => businessDate(new Date().toISOString())
const moveDays = (d: string, days: number) => new Date(Date.parse(d) + days * 86400_000).toISOString().slice(0, 10)
const quantity = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 })
const receivedTime = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Asia/Samarkand', hour: '2-digit', minute: '2-digit' })

function itemQuantity(item: Sales['by_item'][number]) {
  if (item.weight_kg == null && item.portion_qty == null) return quantity.format(item.qty)
  return [
    item.portion_qty ? `${quantity.format(item.portion_qty)} шт.` : '',
    item.weight_kg ? `${quantity.format(item.weight_kg)} кг` : '',
  ].filter(Boolean).join(' · ') || '—'
}

export function ReportsView() {
  const { session } = useRuntime()
  const { online, pending, blocked } = useSyncState()
  const token = session?.token
  const [from, setFrom] = useState(today)
  const [to, setTo] = useState(today)
  const [reload, setReload] = useState(0)
  const [tab, setTab] = useState<'sales' | 'operations'>('sales')
  const [rank, setRank] = useState<Ranking>('revenue')
  const [result, setResult] = useState<{ key: string; at?: number; sales?: Sales; operations?: Operations; error?: boolean } | null>(null)
  const valid = !!from && !!to && from <= to && Date.parse(to) - Date.parse(from) <= 365 * 86400_000
  const key = `${tab}:${from}:${to}:${reload}`
  const current = result?.key === key && valid && online ? result : null
  const sending = pending > blocked
  useEffect(() => {
    if (!token || !valid || !online) return
    let active = true
    const timer = setTimeout(() => {
      const request = tab === 'sales'
        ? api.reportSales(token, from, to).then((sales) => ({ sales: sales as unknown as Sales }))
        : rpc<Operations>('report_service_patterns', { p_token: token, p_from: from, p_to: to }).then((operations) => ({ operations }))
      request.then(
        (data) => { if (active) setResult({ key, at: Date.now(), ...data }) },
        () => { if (active) setResult({ key, error: true }) },
      )
    }, sending ? 600 : 180)
    return () => { active = false; clearTimeout(timer) }
  }, [token, from, to, valid, key, online, tab, sending])
  const preset = (a: string, b: string) => { setFrom(a); setTo(b) }
  const data = current?.sales
  const byRank = RANKINGS[rank]
  const ranked = data?.by_item.filter((i) => rank === 'revenue' || byRank.value(i) > 0)
    .toSorted((a, b) => byRank.value(b) - byRank.value(a) || a.name.localeCompare(b.name, 'ru')) ?? []
  const peakDay = Math.max(1, ...(data?.by_day.map((day) => day.revenue) ?? []))
  return (
    <div className="page grid gap-4">
      <section className={`panel ${styles.controls}`}>
        <div className={styles.scope} role="group" aria-label="Вид отчёта">
          <button className="btn" aria-pressed={tab === 'sales'} onClick={() => setTab('sales')}>Продажи</button>
          <button className="btn" aria-pressed={tab === 'operations'} onClick={() => setTab('operations')}>Действия кассы</button>
        </div>
        <div className="flex flex-wrap gap-2 items-end">
          <label className="grid gap-1">С даты<input type="date" className="input" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
          <label className="grid gap-1">По дату<input type="date" className="input" value={to} onChange={(e) => setTo(e.target.value)} /></label>
          <button className="btn" disabled={!online || !valid} onClick={() => setReload((v) => v + 1)}>Обновить</button>
        </div>
        <div className={styles.shortcuts} role="group" aria-label="Период">
          <button className="btn" onClick={() => preset(today(), today())}>Сегодня</button>
          <button className="btn" onClick={() => preset(moveDays(today(), -1), moveDays(today(), -1))}>Вчера</button>
          <button className="btn" onClick={() => preset(moveDays(today(), -6), today())}>7 дней</button>
          <button className="btn" onClick={() => preset(today().slice(0, 8) + '01', today())}>Месяц</button>
        </div>
      </section>
      {process.env.NEXT_PUBLIC_CHICKENFIT_LOCAL_PREVIEW === '1' && <p className="muted">Тестовые операции этой кассы.</p>}
      {!valid && <p role="alert" className="banner banner-warn">Укажите даты по порядку и выберите период до 366 дней.</p>}
      {!online && <p role="status" className="banner banner-warn">Для загрузки отчёта требуется интернет.</p>}
      {online && pending > 0 && <p role="status" className="banner banner-warn">
        В отчёт ещё могут не войти изменения с этой кассы. Ждут отправки {pending - blocked}, требуют проверки {blocked}.
      </p>}
      {online && valid && !current && <p role="status" className="muted">Загружаем отчёт…</p>}
      {current?.error && <p role="alert" className="banner banner-danger">Отчёт не загрузился. Нажмите «Обновить».</p>}
      {current?.at && <p className="muted">Данные получены с сервера в {receivedTime.format(current.at)} по Самарканду.</p>}
      {data && <>
        {data.quality.earliest_any_day && from < data.quality.earliest_any_day && (
          <p className="banner banner-warn">Серверная история начинается {data.quality.earliest_any_day}.</p>
        )}
        {data.quality.flagged_orders > 0 && <p className="banner banner-warn">В период входят восстановленные записи с неполными данными: {data.quality.flagged_orders}.</p>}
        {!!data.quality.paid_date_inferred && <p className="banner banner-warn">Дата оплаты восстановлена по дате заказа: {data.quality.paid_date_inferred}.</p>}
        {!!data.quality.mixed_tender_reopens && <p className="banner banner-warn">У {data.quality.mixed_tender_reopens} старых заказов способ оплаты меняли. Сверьте суммы наличных и Click / Payme с чеками.</p>}
        {!!data.quality.unallocated_orders && (
          <p className="banner banner-warn">{formatUZS(data.totals.unallocated ?? 0)} сум входят в выручку. Детализация блюд отсутствует у {data.quality.unallocated_orders} заказов.</p>
        )}
        <div className={styles.metrics}>
          {([['Выручка', data.totals.revenue], ['Наличные', data.totals.cash], ['Click / Payme', data.totals.click],
            ['Скидки', data.totals.discounts], ['Доставка', data.totals.delivery], ['Способ не записан', data.totals.other_payment]] as const)
            .filter(([, amount]) => amount != null).map(([label, amount]) => (
              <div key={label} className="panel p-3"><div className="muted">{label}</div><div className="text-2xl font-bold tabular-nums">{formatUZS(amount!)}</div></div>
            ))}
          <div className="panel p-3"><div className="muted">Оплачено заказов</div><div className="text-2xl font-bold">{data.totals.orders}</div>
            <p className="muted">Отменено {data.totals.cancelled} · открыто {data.totals.unpaid_open}</p></div>
          <div className="panel p-3"><div className="muted">Средний чек</div><div className="text-2xl font-bold tabular-nums">{data.totals.orders > 0 ? formatUZS(Math.round(data.totals.revenue / data.totals.orders)) : '—'}</div></div>
        </div>
        <RevenueBreakdown data={data} />
        {data.by_day.length === 0 ? <p className="muted">За выбранный период нет оплаченных заказов.</p> : (
          <section className="panel p-4 overflow-auto">
            <h2 className="font-bold mb-1">По дням</h2>
            <p className="muted mb-2">Даты оплаты по Самарканду. Суммы в сумах.</p>
            <table className="data"><thead><tr><th>Дата</th><th className="num">Чеки</th><th className="num">Выручка</th><th className="num">Наличные</th><th className="num">Click / Payme</th></tr></thead>
              <tbody>{data.by_day.map((d) => <tr key={d.day}><td>{d.day}</td><td className="num">{d.orders}</td>
                <td className={`num ${styles.revenue}`}>{formatUZS(d.revenue)}<span className={styles.bar} style={{ width: `${100 * d.revenue / peakDay}%` }} aria-hidden /></td>
                <td className="num">{formatUZS(d.cash ?? 0)}</td><td className="num">{formatUZS(d.click ?? 0)}</td></tr>)}</tbody>
            </table>
          </section>
        )}
        {(data.by_item.length > 0 || data.by_cashier.length > 0) && <div className="grid gap-4" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 320px), 1fr))' }}>
          {data.by_item.length > 0 && <section className="panel p-4 overflow-auto">
            <h2 className="font-bold mb-2">{byRank.title}</h2>
            <div className={`${styles.scope} mb-3`} role="group" aria-label="Сортировка блюд">
              {(Object.keys(RANKINGS) as Ranking[]).map((mode) => <button key={mode} className="btn" aria-pressed={rank === mode} onClick={() => setRank(mode)}>{RANKINGS[mode].label}</button>)}
            </div>
            {ranked.length === 0 ? <p className="muted">За этот период нет продаж в выбранной единице.</p> : (
              <table className="data"><thead><tr><th>Блюдо</th><th className="num">Продано</th><th className="num">После скидки</th></tr></thead>
                <tbody>{ranked.map((i) => <tr key={i.id ?? i.name}><td>{i.name}</td><td className="num">{itemQuantity(i)}</td><td className="num">{formatUZS(i.net)}</td></tr>)}</tbody>
              </table>
            )}
          </section>}
          {data.by_cashier.length > 0 && <section className="panel p-3 overflow-auto">
            <h2 className="font-bold mb-2">По кассирам</h2>
            <table className="data"><thead><tr><th>Кассир заказа</th><th className="num">Чеки</th><th className="num">Выручка</th></tr></thead>
              <tbody>{data.by_cashier.map((c) => <tr key={c.cashier}><td>{c.cashier}</td><td className="num">{c.orders}</td><td className="num">{formatUZS(c.revenue)}</td></tr>)}</tbody>
            </table>
          </section>}
        </div>}
      </>}
      {current?.operations && <ServicePatterns data={current.operations} />}
    </div>
  )
}

function RevenueBreakdown({ data }: { data: Sales }) {
  const { delivery, unallocated, revenue } = data.totals
  if (delivery == null || unallocated == null || data.totals.orders === 0) return null
  const dishes = data.by_item.reduce((sum, item) => sum + item.net, 0)
  const difference = revenue - (dishes + delivery + unallocated)
  return (
    <>
      <details className={`panel ${styles.breakdown}`}>
        <summary className="font-bold">Как сходится выручка</summary>
        <dl className={styles.counts}>
          <div><dt>Блюда после скидок</dt><dd>{formatUZS(dishes)} сум</dd></div>
          <div><dt>Доставка</dt><dd>{formatUZS(delivery)} сум</dd></div>
          <div><dt>Без детализации по блюдам</dt><dd>{formatUZS(unallocated)} сум</dd></div>
          <div><dt>Выручка в отчёте</dt><dd>{formatUZS(revenue)} сум</dd></div>
        </dl>
      </details>
      {difference !== 0 && <p role="alert" className="banner banner-warn">Разница {formatUZS(difference)} сум. Сверьте заказы за этот период.</p>}
    </>
  )
}

function ServicePatterns({ data }: { data: Operations }) {
  const { weight, catalog } = data
  return (
    <>
      <section className={`panel ${styles.breakdown}`}>
        <h2 className="font-bold">Оплаченные позиции</h2>
        <p className="muted">По дате оплаты. Изменения каталога ниже учитываются по дате события.</p>
        <dl className={styles.counts}>
          <div><dt>Итоговая цена отличается</dt><dd>{data.changed_prices} из {data.price_checks} строк</dd></div>
          <div><dt>Вес меняли после добавления</dt><dd>{weight.edited} строк</dd></div>
        </dl>
        {data.price_checks < data.recorded_lines && <p className="muted">В части строк исходная цена не записана.</p>}
        <h3 className="font-bold">Как задали вес при добавлении</h3>
        <dl className={styles.counts}>
          <div><dt>Быстрый выбор</dt><dd>{weight.preset}</dd></div>
          <div><dt>Ввод граммов</dt><dd>{weight.manual}</dd></div>
          <div><dt>Ввод суммы</dt><dd>{weight.amount}</dd></div>
          <div><dt>Способ не записан</dt><dd>{weight.unknown}</dd></div>
        </dl>
      </section>
      {data.popular_weights.length > 0 && <section className="panel p-4 overflow-auto">
        <h2 className="font-bold mb-2">Итоговые проданные веса</h2>
        <table className="data">
          <thead><tr><th>Блюдо</th><th className="num">Вес, г</th><th className="num">Заказов</th><th className="num">Позиций</th></tr></thead>
          <tbody>{data.popular_weights.map((item) => (
            <tr key={`${item.product_id ?? item.name}:${item.grams}`}>
              <td>{item.name}</td><td className="num">{quantity.format(item.grams)}</td>
              <td className="num">{item.orders}</td><td className="num">{item.lines}</td>
            </tr>
          ))}</tbody>
        </table>
      </section>}
      <section className={`panel ${styles.breakdown}`}>
        <h2 className="font-bold">Изменения каталога</h2>
        <dl className={styles.counts}>
          <div><dt>Добавлено</dt><dd>{catalog.created}</dd></div>
          <div><dt>Отправлено в архив</dt><dd>{catalog.archived}</dd></div>
          <div><dt>Возвращено</dt><dd>{catalog.restored}</dd></div>
          <div><dt>Другие правки</dt><dd>{catalog.edited}</dd></div>
        </dl>
      </section>
    </>
  )
}
