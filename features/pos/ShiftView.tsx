'use client'

import { useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { rpc } from '@/data/api'
import { dismissShiftAliasNotice, getShiftAlias, listShiftAliasNotices } from '@/data/shift-aliases'
import { formatUZS } from '@/domain/money'
import { localShiftSummary, type Shift, type ShiftSummary } from '@/domain/order'
import { useRuntime, api, getEngine, useSyncState } from '@/features/app/runtime'
import { closeShift, openShift } from './actions'
import { Money, Numpad } from './common'
import { printJob } from './print'
import { useOpenShift } from './useData'
import { cacheShiftRows } from './shifts'

type Report = { shiftId: string; summary: ShiftSummary; local: boolean }
type CashMode = 'open' | 'opening-cash' | 'close' | 'reconcile'
const date = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Asia/Samarkand', dateStyle: 'short', timeStyle: 'short' })
const money = (value: number) => `${formatUZS(value)} сум`

export function ShiftConflictNotices() {
  const { db } = useRuntime()
  const notices = useLiveQuery(() => listShiftAliasNotices(db), [db])
  if (!notices?.length) return null
  return (
    <div className="notices">
      {notices.map(({ id, alias }) => (
        <div key={id} className="banner banner-warn flex flex-wrap items-center justify-between gap-2" role="alert">
          <div>
            {alias.opening && !alias.opening.dismissed && <p>На сервере уже была открыта смена. Размен с этой кассы сохранён отдельно.
              {alias.opening.cash != null && <> Размен · {money(alias.opening.cash)}.</>}
            </p>}
            {alias.closing && !alias.closing.dismissed && <p>Закрытие с этой кассы не изменило смену на сервере. Пересчёт сохранён отдельно.
              {alias.closing.cash != null && <> Пересчитано · {money(alias.closing.cash)}.</>}
            </p>}
            {!alias.closing && alias.unconfirmedClose && !alias.unconfirmedClose.dismissed &&
              <p>Пересчёт {money(alias.unconfirmedClose.countedCash)} сохранён на этой кассе. Проверьте итог смены.</p>}
          </div>
          <button className="btn" onClick={() => void dismissShiftAliasNotice(db, id, alias)}>Понятно</button>
        </div>
      ))}
    </div>
  )
}

export function ShiftView() {
  const { db, session, deviceId } = useRuntime()
  const { online, pending } = useSyncState()
  const shift = useOpenShift()
  const last = useLiveQuery(async () => {
    const closed = await db.shifts.where('status').equals('closed').toArray()
    return closed.sort((a, b) => Date.parse(b.openedAt) - Date.parse(a.openedAt))
  }, [db])
  const [cash, setCash] = useState('')
  const [notes, setNotes] = useState('')
  const [opening, setOpening] = useState('')
  const [report, setReport] = useState<Report | null>(null)
  const [mode, setMode] = useState<CashMode | null>(null)
  const [target, setTarget] = useState<Shift | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [pendingCloseId, setPendingCloseId] = useState<string | null>(null)
  const pendingCloseAlias = useLiveQuery(() => pendingCloseId ? getShiftAlias(db, pendingCloseId) : undefined, [db, pendingCloseId])
  const reportId = report?.shiftId
  const reportAlias = useLiveQuery(() => reportId ? getShiftAlias(db, reportId) : undefined, [db, reportId])
  const previous = last?.[0]
  const unreconciled = last?.find((s) => s.source === 'pos' && s.countedCash == null)
  const missingOpening = !!target?.autoWindow && !target.openingCashConfirmedAt
  const verified = !shift?.autoWindow || !!shift.openingCashConfirmedAt

  if (shift === undefined) return <p className="page muted" role="status">Загружаем смену…</p>

  const act = async (fn: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    setPendingCloseId(null)
    try { await fn() }
    catch { setError('Действие не подтверждено. Проверьте связь и повторите.') }
    finally { setBusy(false) }
  }
  const selectForm = (next: CashMode, selected?: Shift) => { setMode(next); setTarget(selected ?? null) }
  const clearForm = () => { setCash(''); setNotes(''); setOpening(''); setMode(null); setTarget(null) }
  const viewReport = async (s: Shift, allowLocal = false) => {
    if (online && await db.outbox.count() === 0) {
      try {
        const summary = await api.reportShift(session!.token, s.id) as unknown as ShiftSummary
        setReport({ shiftId: s.id, summary, local: false })
        return
      } catch (cause) { if (!allowLocal) throw cause }
    } else if (!allowLocal) {
      throw new Error('Waiting for server')
    }
    setReport({ shiftId: s.id, summary: localShiftSummary(s, await db.orders.toArray()), local: true })
  }
  const saveCash = () => act(async () => {
    const amount = Number(cash)
    if (!cash || !Number.isSafeInteger(amount) || amount < 0 || amount > 500_000_000) {
      setError('Введите сумму наличных в целых сумах.')
      return
    }
    if (mode === 'open') {
      await openShift(db, session!.staff.name, amount, deviceId!)
      setReport(null)
    } else if (mode === 'close' && target) {
      const closed = await closeShift(db, target, amount, notes)
      await getEngine().sync()
      setReport(null)
      const alias = await getShiftAlias(db, closed.id)
      let confirmed: ShiftSummary | undefined
      if (!alias && await db.outbox.count() === 0) {
        try { confirmed = await api.reportShift(session!.token, closed.id) as unknown as ShiftSummary }
        catch { /* Серверный итог можно запросить после восстановления связи. */ }
      }
      if (confirmed && !confirmed.closed_at) {
        setError('Смена ещё открыта на сервере. Проверьте X-отчёт перед закрытием.')
      } else if (confirmed?.counted_cash == null) {
        if (!alias?.closing) setPendingCloseId(closed.id)
      } else if (confirmed.counted_cash !== amount) {
        setReport({ shiftId: closed.id, summary: confirmed, local: false })
        setError(`На сервере уже записан пересчёт ${money(confirmed.counted_cash)}. Сверьте итог смены.`)
      } else {
        setNotice('Смена закрыта. Итог доступен для просмотра и печати.')
      }
    } else if (mode === 'opening-cash' || mode === 'reconcile') {
      if (!target) return
      if (opening && Number(opening) > 500_000_000) { setError('Проверьте сумму размена.'); return }
      const row = await rpc<Record<string, unknown>>('pos_reconcile_shift', {
        p_token: session!.token, p_shift_id: target.id,
        p_initial_cash: mode === 'opening-cash' ? amount : opening ? Number(opening) : null,
        p_counted_cash: mode === 'reconcile' ? amount : null,
        p_notes: notes.trim() || null,
      })
      await cacheShiftRows(db, [row])
      setReport(null)
      setNotice('Пересчёт сохранён.')
    }
    clearForm()
  })

  return (
    <div className="page grid gap-4" style={{ maxWidth: 720 }}>
      {shift ? (
        <section className="panel p-4 grid gap-3">
          <h2 className="text-xl font-bold">Открыта{shift.number ? ` смена №${shift.number}` : ' смена'}</h2>
          <p className="muted">{date.format(new Date(shift.openedAt))} · {shift.cashierName}</p>
          {shift.source === 'legacy_rescue' && <p className="banner banner-warn">Смена перенесена со старой кассы. Если она уже закончилась, закройте её здесь.</p>}
          <p>{verified ? `Размен при открытии · ${money(shift.initialCash)}` : 'Размен при открытии не подтверждён.'}</p>
          <div className="flex flex-wrap gap-2">
            {!verified && <button className="btn" disabled={busy || !online || !!mode} onClick={() => selectForm('opening-cash', shift)}>Указать размен</button>}
            <button className="btn" disabled={busy || !!mode} onClick={() => void act(() => viewReport(shift, true))}>X-отчёт</button>
            <button className="btn btn-danger" disabled={busy || !!mode} onClick={() => selectForm('close', shift)}>Закрыть смену (Z)</button>
          </div>
        </section>
      ) : (
        <section className="panel p-4 grid gap-3">
          <h2 className="text-xl font-bold">{previous?.dirty ? 'Закрытие ждёт подтверждения' : 'Смена закрыта'}</h2>
          <p className="muted">Касса открывает смену автоматически с 17:00 до 23:00 по времени Самарканда.</p>
          <button className="btn justify-self-start" disabled={busy || !!mode} onClick={() => selectForm('open')}>Открыть вручную</button>
        </section>
      )}
      {unreconciled && <section className="panel p-4 grid gap-2">
        <h2 className="font-bold">Пересчёт наличных · смена №{unreconciled.number}</h2>
        <p className="muted">Смена закончилась {date.format(new Date(unreconciled.closedAt!))}. Запишите сумму, которую пересчитали при закрытии.</p>
        <button className="btn justify-self-start" disabled={busy || !online || !!mode} onClick={() => selectForm('reconcile', unreconciled)}>Внести сумму</button>
      </section>}
      {previous && <section className="panel p-4 grid gap-2">
        <h2 className="font-bold">Последняя закрытая смена{previous.number ? ` №${previous.number}` : ''}</h2>
        <button className="btn justify-self-start" disabled={busy || !online || pending > 0 || !!mode} onClick={() => void act(() => viewReport(previous))}>Итог смены (Z)</button>
        {previous.autoWindow && !previous.openingCashConfirmedAt && previous.countedCash != null &&
          <button className="btn justify-self-start" disabled={busy || !online || !!mode} onClick={() => selectForm('opening-cash', previous)}>Указать размен</button>}
        {(!online || pending > 0) && <p className="muted">Итог с сервера появится после синхронизации.</p>}
      </section>}
      {mode && <section className="panel p-4 grid gap-3" style={{ maxWidth: 440 }}>
        <h2 className="text-lg font-bold">{mode === 'open' || mode === 'opening-cash' ? 'Размен при открытии' : 'Пересчёт наличных'}</h2>
        <label className="grid gap-1">Наличные, сум
          <input className="input" type="text" inputMode="numeric" value={cash}
            onChange={(e) => setCash(e.target.value.replace(/\D/g, '').slice(0, 9))} />
        </label>
        <Numpad value={cash} onChange={setCash} presets={[0, 50000, 100000, 200000]} />
        {mode === 'reconcile' && missingOpening && <label className="grid gap-1">Размен при открытии, если известен
          <input className="input" type="text" inputMode="numeric" value={opening}
            onChange={(e) => setOpening(e.target.value.replace(/\D/g, '').slice(0, 9))} />
        </label>}
        {(mode === 'close' || mode === 'reconcile') && <label className="grid gap-1">Комментарий (необязательно)
          <input className="input" value={notes} maxLength={300} onChange={(e) => setNotes(e.target.value)} />
        </label>}
        <div className="flex flex-wrap gap-2">
          <button className="btn" disabled={busy} onClick={clearForm}>Отмена</button>
          <button className="btn btn-primary" disabled={!cash || busy || (!online && (mode === 'reconcile' || mode === 'opening-cash'))} onClick={() => void saveCash()}>
            {mode === 'open' ? 'Открыть смену' : mode === 'close' ? 'Подтвердить закрытие' : 'Сохранить'}
          </button>
        </div>
      </section>}
      {notice && <p className="banner" role="status">{notice}</p>}
      {pendingCloseId && !pendingCloseAlias?.closing && <p className="banner" role="status">Закрытие записано на этой кассе. Итог ждёт подтверждения сервера.</p>}
      {error && <p className="banner banner-danger" role="alert">{error}</p>}
      {report && !reportAlias && <ReportCard report={report} />}
    </div>
  )
}

function ReportCard({ report: { summary: s, local } }: { report: Report }) {
  return (
    <section className="panel p-4 grid gap-2">
      <h2 className="text-xl font-bold">{s.closed_at ? 'Итог смены (Z)' : 'Текущая смена (X)'}{s.number ? ` · №${s.number}` : ''}</h2>
      {local && <p className="banner banner-warn">Предварительные цифры по заказам на этой кассе. После синхронизации сверьте их с сервером.</p>}
      <Line label="Оплачено заказов" value={s.orders_count} />
      <Line label="Выручка" value={<Money v={s.total_revenue} className="font-bold" />} />
      <Line label="Наличные" value={money(s.cash_revenue)} />
      <Line label="Click / Payme" value={money(s.click_revenue)} />
      <Line label="Скидки" value={money(s.discount_total)} />
      {!!s.retained_cash && <Line label="Наличными до возобновления заказа" value={money(s.retained_cash)} />}
      {!!s.refunded_cash && <Line label="Возвращено наличными" value={money(s.refunded_cash)} />}
      {s.opening_cash_verified === false
        ? <p className="muted">Остаток и расхождение зависят от размена. Размен не подтверждён.</p>
        : <Line label="Ожидается в кассе" value={money(s.expected_cash)} />}
      {s.counted_cash != null && <Line label="Пересчитано" value={money(s.counted_cash)} />}
      {s.counted_cash != null && s.opening_cash_verified !== false && <Line label="Расхождение" value={money(s.counted_cash - s.expected_cash)} />}
      {s.closed_at && s.counted_cash == null && <p className="muted">Наличные при закрытии ещё не сверены.</p>}
      {s.unpaid_open_count > 0 && <Line label="Неоплаченные заказы" value={s.unpaid_open_count} />}
      {!local && s.opening_cash_verified !== false && (!s.closed_at || s.counted_cash != null) &&
        <button className="btn justify-self-start" onClick={() => printJob({ kind: 'shift', type: s.closed_at ? 'Z' : 'X', summary: s })}>Распечатать</button>}
    </section>
  )
}

function Line({ label, value }: { label: string; value: React.ReactNode }) {
  return <div className="flex justify-between gap-3 py-1" style={{ borderBottom: '1px solid var(--border)' }}><span>{label}</span><span>{value}</span></div>
}
