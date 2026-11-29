'use client'

import { useEffect, useState } from 'react'
import { formatUZS } from '@/domain/money'
import { businessDate } from '@/domain/order'
import { useRuntime, api, useSyncState } from '@/features/app/runtime'

type Sales = {
  totals: { orders: number; revenue: number; cash: number; click: number; discounts: number; cancelled: number; unpaid_open: number; delivery?: number; other_payment?: number; unallocated?: number }
  by_day: Array<{ day: string; orders: number; revenue: number; cash: number | null; click: number | null; legacy_orders: number }>
  by_item: Array<{ id?: string; name: string; qty: number; portion_qty?: number; weight_kg?: number; net: number }>
  by_cashier: Array<{ cashier: string; orders: number; revenue: number }>
  quality: { flagged_orders: number; earliest_any_day: string | null; paid_date_inferred?: number; unallocated_orders?: number; mixed_tender_reopens?: number }
}

const today = () => businessDate(new Date().toISOString())
const moveDays = (d: string, days: number) => new Date(Date.parse(d) + days * 86400_000).toISOString().slice(0, 10)
const quantity = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 })

function itemQuantity(item: Sales['by_item'][number]) {
  if (item.weight_kg == null && item.portion_qty == null) return quantity.format(item.qty)
  return [
    item.portion_qty ? `${quantity.format(item.portion_qty)} шт.` : '',
    item.weight_kg ? `${quantity.format(item.weight_kg)} кг` : '',
  ].filter(Boolean).join(' · ') || '—'
}

export function ReportsView() {
  const { session } = useRuntime()
  const { online, pending } = useSyncState()
  const token = session?.token
  const [from, setFrom] = useState(today)
  const [to, setTo] = useState(today)
  const [reload, setReload] = useState(0)
  const [result, setResult] = useState<{ key: string; sales?: Sales; error?: boolean } | null>(null)
  const valid = !!from && !!to && from <= to && Date.parse(to) - Date.parse(from) <= 365 * 86400_000
  const key = `${from}:${to}:${reload}`
  const current = result?.key === key && valid && online ? result : null
  useEffect(() => {
    if (!token || !valid || !online) return
    let active = true
    const timer = setTimeout(() => {
      api.reportSales(token, from, to).then(
        (data) => { if (active) setResult({ key, sales: data as unknown as Sales }) },
        () => { if (active) setResult({ key, error: true }) },
      )
    }, 180)
    return () => { active = false; clearTimeout(timer) }
  }, [token, from, to, valid, key, online])
  const preset = (a: string, b: string) => { setFrom(a); setTo(b) }
  const data = current?.sales
  return (
    <div className="page grid gap-4">
      <div className="flex flex-wrap gap-2 items-center">
        <button className="btn" onClick={() => preset(today(), today())}>Сегодня</button>
        <button className="btn" onClick={() => preset(moveDays(today(), -1), moveDays(today(), -1))}>Вчера</button>
        <button className="btn" onClick={() => preset(moveDays(today(), -6), today())}>7 дней</button>
        <button className="btn" onClick={() => preset(today().slice(0, 8) + '01', today())}>Месяц</button>
        <button className="btn" disabled={!online || !valid} onClick={() => setReload((v) => v + 1)}>Обновить</button>
      </div>
      <div className="flex flex-wrap gap-2 items-end">
        <label className="grid gap-1">С даты<input type="date" className="input" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
        <label className="grid gap-1">По дату<input type="date" className="input" value={to} onChange={(e) => setTo(e.target.value)} /></label>
      </div>
      <p className="muted">Выручка по дате оплаты · время Самарканда · суммы в сумах.</p>
      {!valid && <p role="alert" className="banner banner-warn">Укажите даты по порядку и выберите период до 366 дней.</p>}
      {!online && <p role="status" className="banner banner-warn">Для загрузки отчёта требуется интернет.</p>}
      {online && pending > 0 && <p role="status" className="banner banner-warn">В кассе есть неотправленные изменения. Обновите отчёт после синхронизации.</p>}
      {online && valid && !current && <p role="status" className="muted">Загружаем отчёт…</p>}
      {current?.error && <p role="alert" className="banner banner-danger">Отчёт не загрузился. Нажмите «Обновить».</p>}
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
        <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 160px), 1fr))' }}>
          {([['Выручка', data.totals.revenue], ['Наличные', data.totals.cash], ['Click / Payme', data.totals.click],
            ['Скидки', data.totals.discounts], ['Доставка', data.totals.delivery], ['Способ не записан', data.totals.other_payment]] as const)
            .filter(([, amount]) => amount != null).map(([label, amount]) => (
              <div key={label} className="panel p-3"><div className="muted">{label}</div><div className="text-2xl font-bold tabular-nums">{formatUZS(amount!)}</div></div>
            ))}
          <div className="panel p-3"><div className="muted">Оплачено заказов</div><div className="text-2xl font-bold">{data.totals.orders}</div>
            <p className="muted">Отменено {data.totals.cancelled} · открыто {data.totals.unpaid_open}</p></div>
        </div>
        {data.by_day.length === 0 ? <p className="muted">За выбранный период нет оплаченных заказов.</p> : (
          <section className="panel p-3 overflow-auto">
            <h2 className="font-bold mb-2">По дням</h2>
            <table className="data"><thead><tr><th>Дата</th><th className="num">Чеки</th><th className="num">Выручка</th><th className="num">Наличные</th><th className="num">Click / Payme</th></tr></thead>
              <tbody>{data.by_day.map((d) => <tr key={d.day}><td>{d.day}</td><td className="num">{d.orders}</td><td className="num">{formatUZS(d.revenue)}</td><td className="num">{formatUZS(d.cash ?? 0)}</td><td className="num">{formatUZS(d.click ?? 0)}</td></tr>)}</tbody>
            </table>
          </section>
        )}
        {(data.by_item.length > 0 || data.by_cashier.length > 0) && <div className="grid gap-4" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 320px), 1fr))' }}>
          {data.by_item.length > 0 && <section className="panel p-3 overflow-auto">
            <h2 className="font-bold mb-2">Блюда по выручке</h2>
            <table className="data"><thead><tr><th>Блюдо</th><th className="num">Продано</th><th className="num">После скидки</th></tr></thead>
              <tbody>{data.by_item.map((i) => <tr key={i.id ?? i.name}><td>{i.name}</td><td className="num">{itemQuantity(i)}</td><td className="num">{formatUZS(i.net)}</td></tr>)}</tbody>
            </table>
          </section>}
          {data.by_cashier.length > 0 && <section className="panel p-3 overflow-auto">
            <h2 className="font-bold mb-2">По кассирам</h2>
            <table className="data"><thead><tr><th>Кассир заказа</th><th className="num">Чеки</th><th className="num">Выручка</th></tr></thead>
              <tbody>{data.by_cashier.map((c) => <tr key={c.cashier}><td>{c.cashier}</td><td className="num">{c.orders}</td><td className="num">{formatUZS(c.revenue)}</td></tr>)}</tbody>
            </table>
          </section>}
        </div>}
      </>}
    </div>
  )
}
