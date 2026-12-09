'use client'

import { useEffect, useState } from 'react'
import { ArrowDownToLine, Banknote, CalendarDays, ChartNoAxesCombined, CircleAlert, CreditCard, ReceiptText, RefreshCw, ShoppingBag, Truck, Utensils } from 'lucide-react'
import { formatUZS } from '@/domain/money'
import { businessDate, TYPE_LABEL, type OrderType } from '@/domain/order'
import { useRuntime, api, useSyncState } from '@/features/app/runtime'
import { rpc } from '@/data/api'
import styles from './ReportsView.module.css'

type Sales = {
  as_of?: string
  totals: { orders: number; revenue: number; cash: number; click: number; discounts: number; cancelled: number; unpaid_open: number; delivery?: number; other_payment?: number; unallocated?: number }
  by_day: Array<{ day: string; orders: number; revenue: number; cash: number | null; click: number | null; other_payment?: number; legacy_orders: number }>
  by_item: Array<{ id?: string; name: string; qty: number; portion_qty?: number; weight_kg?: number; net: number }>
  by_cashier: Array<{ cashier: string; orders: number; revenue: number }>
  by_channel?: Array<{ order_type: OrderType; orders: number; revenue: number }>
  quality: { flagged_orders: number; earliest_any_day: string | null; paid_date_inferred?: number; undated_legacy_orders?: number; undated_legacy_amount?: number; unallocated_orders?: number; mixed_tender_reopens?: number; inconsistent_item_orders?: number; reopened_orders?: number }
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
const reportDay = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', day: 'numeric', month: 'short' })
const reportDate = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' })
const channelIcons = { dine_in: Utensils, takeaway: ShoppingBag, delivery: Truck }
const fmtDay = (day: string) => reportDay.format(new Date(day + 'T00:00:00Z'))

function downloadSales(data: Sales, from: string, to: string) {
  const csv = [
    'Дата оплаты;Чеки;Выручка (сум);Наличные (сум);Click / Payme (сум);Другой способ или не записан (сум)',
    ...data.by_day.map((d) => [d.day, d.orders, d.revenue, d.cash ?? '', d.click ?? '', d.other_payment ?? ''].join(';')),
  ].join('\r\n')
  const url = URL.createObjectURL(new Blob(['\ufeff', csv], { type: 'text/csv;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = url
  link.download = `chicken-fit-sales-${from}-${to}.csv`
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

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
  const hasOtherPayment = data?.by_day.some((day) => (day.other_payment ?? 0) !== 0)
  const reportAt = data?.as_of && Number.isFinite(Date.parse(data.as_of)) ? Date.parse(data.as_of) : current?.at
  const nowDay = today()
  const presets = [
    ['Сегодня', nowDay, nowDay],
    ['Вчера', moveDays(nowDay, -1), moveDays(nowDay, -1)],
    ['7 дней', moveDays(nowDay, -6), nowDay],
    ['Месяц', nowDay.slice(0, 8) + '01', nowDay],
  ] as const
  return (
    <div className={`page ${styles.report}`}>
      <section className={`panel ${styles.controls}`}>
        <div className={styles.controlTop}>
          <div className={styles.periodTitle}><CalendarDays size={20} aria-hidden /><span>
            {valid ? from === to ? reportDate.format(new Date(from + 'T00:00:00Z')) : `${fmtDay(from)} — ${reportDate.format(new Date(to + 'T00:00:00Z'))}` : 'Выберите период'}
          </span></div>
          <div className={styles.scope} role="group" aria-label="Вид отчёта">
            <button className="btn" aria-pressed={tab === 'sales'} onClick={() => setTab('sales')}>Продажи</button>
            <button className="btn" aria-pressed={tab === 'operations'} onClick={() => setTab('operations')}>Действия кассы</button>
          </div>
        </div>
        <div className={styles.controlTop}>
          <div className={styles.shortcuts} role="group" aria-label="Период">
            {presets.map(([label, start, end], index) => <button key={label} className="btn"
              aria-pressed={from === start && to === end && presets.findIndex(([, a, b]) => a === start && b === end) === index}
              onClick={() => preset(start, end)}>{label}</button>)}
          </div>
          <div className={styles.range}>
            <label className="field-label">С даты<input type="date" className="input" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
            <label className="field-label">По дату<input type="date" className="input" value={to} onChange={(e) => setTo(e.target.value)} /></label>
            <button className="btn" disabled={!online || !valid} onClick={() => setReload((v) => v + 1)}><RefreshCw size={16} aria-hidden />Обновить</button>
          </div>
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
      {reportAt && <p className={styles.timestamp}>Обновлено в {receivedTime.format(reportAt)} по Самарканду.</p>}
      {data && <>
        <div className={styles.overview}>
          <div className={`panel ${styles.revenueHero}`}>
            <div className={styles.metricLabel}><ChartNoAxesCombined size={20} aria-hidden /><span>Выручка</span></div>
            <strong className="tabular-nums">{formatUZS(data.totals.revenue)}</strong>
            <div>сум по оплаченным заказам</div>
            <small>По дате последней оплаты. Движения денег и долги учитываются отдельно.</small>
          </div>
          <div className={styles.overviewMetrics}>
            <div className={`panel ${styles.metric}`}><div className={styles.metricLabel}><ReceiptText size={18} aria-hidden />Оплачено заказов</div><strong>{data.totals.orders}</strong></div>
            <div className={`panel ${styles.metric}`}><div className={styles.metricLabel}>Средний чек</div><strong className="tabular-nums">{data.totals.orders > 0 ? formatUZS(Math.round(data.totals.revenue / data.totals.orders)) : '—'}</strong></div>
            <div className={`panel ${styles.metric}`}><div className={styles.metricLabel}>Скидки</div><strong className="tabular-nums">{formatUZS(data.totals.discounts)}</strong></div>
            <div className={`panel ${styles.metric}`}><div className={styles.metricLabel}>По дате заказа в системе</div><p>Отменено и объединено <b>{data.totals.cancelled}</b><br />Открыто <b>{data.totals.unpaid_open}</b></p></div>
          </div>
        </div>
        <ReportQuality data={data} from={from} />
        {data.by_day.length === 0 ? <p className="muted">За выбранный период нет оплаченных заказов.</p> : (
          <section className={`panel ${styles.trend}`}>
            <div className={styles.controlTop}>
              <div><h2 className={styles.sectionTitle}>Выручка по дням</h2><div className="muted">Дата оплаты по Самарканду · сум</div></div>
              <button className="btn" onClick={() => downloadSales(data, from, to)}><ArrowDownToLine size={18} aria-hidden />Скачать CSV</button>
            </div>
            {data.by_day.length > 1 && data.by_day.length <= 31 && (
              <div className={styles.trendBars} role="img" aria-label="Выручка по дням. Точные суммы приведены в таблице ниже.">
                {data.by_day.map((d) => <div key={d.day} className={styles.trendPoint} title={`${fmtDay(d.day)} · ${formatUZS(d.revenue)} сум`}>
                  <span style={{ height: `${100 * d.revenue / peakDay}%` }} />
                  {(data.by_day.length <= 7 || d === data.by_day[0] || d === data.by_day.at(-1)) && <small>{fmtDay(d.day)}</small>}
                </div>)}
              </div>
            )}
            <details className={styles.dailyRows} open={data.by_day.length === 1 || undefined}>
              <summary>Суммы по дням</summary>
              <div className={styles.tableScroll}>
                <table className="data"><thead><tr><th>Дата</th><th className="num">Чеки</th><th className="num">Выручка</th><th className="num">Наличные</th><th className="num">Click / Payme</th>{hasOtherPayment && <th className="num">Другой или неизвестный</th>}</tr></thead>
                  <tbody>{data.by_day.map((d) => <tr key={d.day}><td><time dateTime={d.day} title={d.day}>{fmtDay(d.day)}</time></td><td className="num">{d.orders}</td>
                    <td className="num font-bold">{formatUZS(d.revenue)}</td>
                    <td className="num">{d.cash == null ? '—' : formatUZS(d.cash)}</td><td className="num">{d.click == null ? '—' : formatUZS(d.click)}</td>
                    {hasOtherPayment && <td className="num">{d.other_payment == null ? '—' : formatUZS(d.other_payment)}</td>}</tr>)}</tbody>
                </table>
              </div>
            </details>
          </section>
        )}
        <div className={styles.detailGrid}><PaymentBreakdown data={data} /><ChannelBreakdown data={data} /></div>
        <RevenueBreakdown data={data} />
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
          {data.by_cashier.length > 0 && <section className="panel p-4 overflow-auto">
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

function ReportQuality({ data, from }: { data: Sales; from: string }) {
  const q = data.quality
  const daily = data.by_day.reduce((sum, day) => sum + day.revenue, 0)
  const notices = [
    q.earliest_any_day && from < q.earliest_any_day && `Серверная история начинается ${q.earliest_any_day}.`,
    q.flagged_orders > 0 && `У восстановленных чеков есть замечания · ${q.flagged_orders}.`,
    !!q.paid_date_inferred && `Дата оплаты восстановлена по дате заказа · ${q.paid_date_inferred}.`,
    !!q.undated_legacy_orders && `За всю историю · ${q.undated_legacy_orders} оплаченных чеков без даты на ${formatUZS(q.undated_legacy_amount ?? 0)} сум. Сверьте их по исходным чекам.`,
    !!q.mixed_tender_reopens && `Суммы наличных и Click / Payme требуют сверки с чеками · у ${q.mixed_tender_reopens} старых заказов менялся способ оплаты.`,
    !!q.reopened_orders && `Возобновляли ${q.reopened_orders} оплаченных заказов. Дата и сумма в прошлых отчётах могли измениться.`,
    !!q.unallocated_orders && `${formatUZS(data.totals.unallocated ?? 0)} сум включены в выручку без распределения по блюдам · ${q.unallocated_orders} заказов.`,
    !!q.inconsistent_item_orders && `Детализация ${q.inconsistent_item_orders} заказов требует сверки с чеками.`,
    daily !== data.totals.revenue && `Сумма по дням отличается от итога на ${formatUZS(Math.abs(daily - data.totals.revenue))} сум.`,
  ].filter(Boolean)
  return notices.length > 0 && <section className={`panel ${styles.quality}`} aria-label="Данные к сверке">
    <h2 className={styles.sectionTitle}><CircleAlert size={20} aria-hidden />Данные к сверке</h2>
    <ul>{notices.map((note) => typeof note === 'string' && <li key={note}>{note}</li>)}</ul>
  </section>
}

function PaymentBreakdown({ data }: { data: Sales }) {
  const { cash, click, other_payment, revenue } = data.totals
  const difference = revenue - cash - click - (other_payment ?? 0)
  return <section className={`${styles.detail} ${styles.surface}`} aria-label="Способы оплаты">
    <h2 className={styles.sectionTitle}>Способы оплаты</h2>
    <div className={styles.splitBar} aria-hidden>
      {([['cash', cash], ['click', click], ['other', other_payment ?? 0]] as const).map(([id, value]) => value > 0 &&
        <span key={id} data-method={id} style={{ flexGrow: value }} />)}
    </div>
    <div className={styles.paymentList}>
      <div className={`panel ${styles.paymentRow}`}><div><Banknote size={18} aria-hidden /><span>Наличные</span></div><strong className="tabular-nums">{formatUZS(cash)}</strong></div>
      <div className={`panel ${styles.paymentRow}`}><div><CreditCard size={18} aria-hidden /><span>Click / Payme</span></div><strong className="tabular-nums">{formatUZS(click)}</strong></div>
      {!!other_payment && <div className={styles.paymentRow}><span>Другой способ или не записан</span><strong>{formatUZS(other_payment)}</strong></div>}
    </div>
    {difference !== 0 && <p role="alert" className="banner banner-warn">Разница с итоговой выручкой · {formatUZS(difference)} сум.</p>}
  </section>
}

function ChannelBreakdown({ data }: { data: Sales }) {
  if (!data.by_channel?.length) return null
  return <section className={`panel ${styles.detail}`}>
    <h2 className={styles.sectionTitle}>Каналы продаж</h2>
    <div className={styles.channelList}>
      {data.by_channel.map((row) => {
        const Icon = channelIcons[row.order_type]
        return <div key={row.order_type} className={styles.channelRow}>
          <div className={styles.channelIcon}><Icon size={20} aria-hidden /></div>
          <div><strong>{TYPE_LABEL[row.order_type]}</strong><small>{row.orders} чеков</small></div>
          <strong>{formatUZS(row.revenue)} сум</strong>
        </div>
      })}
    </div>
  </section>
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
