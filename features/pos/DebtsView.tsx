'use client'

import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Plus } from 'lucide-react'
import { rpc } from '@/data/api'
import { uuidv4 } from '@/domain/ids'
import { formatUZS } from '@/domain/money'
import { useRuntime, useSyncState } from '@/features/app/runtime'
import { Modal } from './common'

type Debt = { id: string; customer_name: string; phone: string | null; balance: number }
type Debts = { outstanding: number; debts: Debt[] }
type Kind = 'charge' | 'payment' | 'close'
type Entry = { id: string; kind: Kind; amount: number; balance_after: number; occurred_at: string; staff_name: string }
type Edit = { kind: Kind; debt?: Debt }
const LABEL: Record<Kind, string> = { charge: 'Добавить долг', payment: 'Записать погашение', close: 'Закрыть долг' }
const ENTRY: Record<Kind, string> = { charge: 'Начисление', payment: 'Погашение', close: 'Полное погашение' }
const stamp = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Asia/Samarkand', dateStyle: 'short', timeStyle: 'short' })

export function DebtsView() {
  const { session } = useRuntime()
  const { online } = useSyncState()
  const token = session!.token
  const [snapshot, setSnapshot] = useState<Debts | null>(null)
  const [err, setErr] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [settled, setSettled] = useState(false)
  const [edit, setEdit] = useState<Edit | null>(null)
  const [history, setHistory] = useState<Debt | null>(null)

  useEffect(() => {
    if (!online) return
    let active = true
    rpc<Debts>('pos_debts', { p_token: token }).then(
      (next) => { if (active) { setSnapshot(next); setErr('') } },
      () => { if (active) setErr('Не удалось обновить долги.') },
    )
    return () => { active = false }
  }, [token, refresh, online])

  return (
    <div className="page grid gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        {snapshot && <p className="text-lg">К погашению <strong>{formatUZS(snapshot.outstanding)} сум</strong></p>}
        <button className="btn btn-primary" disabled={!online || !snapshot || !!err} onClick={() => setEdit({ kind: 'charge' })}><Plus size={20} aria-hidden /> Новый долг</button>
      </div>
      {!online && <p className="banner banner-warn" role="status">Для записи долга требуется интернет.</p>}
      {err && <div className="banner banner-danger" role="alert">{err} <button className="btn" onClick={() => setRefresh((n) => n + 1)}>Повторить</button></div>}
      {online && !snapshot && !err && <p className="muted" role="status">Загружаем долги…</p>}
      {snapshot && <>
        <label className="flex items-center gap-2 min-h-11"><input type="checkbox" checked={settled} onChange={(e) => setSettled(e.target.checked)} /> Показать закрытые</label>
        {snapshot.debts.filter((debt) => settled || debt.balance > 0).map((debt) => (
          <article key={debt.id} className="panel p-4 grid gap-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div><h2 className="text-lg font-bold wrap-anywhere">{debt.customer_name}</h2>{debt.phone && <p className="muted">{debt.phone}</p>}</div>
              <strong>{debt.balance ? `${formatUZS(debt.balance)} сум` : 'Погашен'}</strong>
            </div>
            <div className="flex flex-wrap gap-2">
              <button className="btn" disabled={!online || !!err} onClick={() => setEdit({ kind: 'charge', debt })}>Добавить</button>
              {debt.balance > 0 && <>
                <button className="btn" disabled={!online || !!err} onClick={() => setEdit({ kind: 'payment', debt })}>Погасить часть</button>
                <button className="btn" disabled={!online || !!err} onClick={() => setEdit({ kind: 'close', debt })}>Закрыть</button>
              </>}
              <button className="btn" disabled={!online} onClick={() => setHistory(debt)}>История</button>
            </div>
          </article>
        ))}
        {!snapshot.debts.some((d) => settled || d.balance > 0) && <p className="muted">Нет {settled ? 'записей' : 'открытых долгов'}.</p>}
      </>}
      {edit && <DebtForm edit={edit} token={token} online={online} onCancel={() => setEdit(null)} onSave={() => { setEdit(null); setRefresh((n) => n + 1) }} />}
      {history && <DebtHistory debt={history} token={token} onClose={() => setHistory(null)} />}
    </div>
  )
}

function DebtForm({ edit, token, online, onCancel, onSave }: { edit: Edit; token: string; online: boolean; onCancel: () => void; onSave: () => void }) {
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const request = useRef<{ signature: string; entryId: string; debtId: string } | null>(null)
  const isClose = edit.kind === 'close'
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!online || saving) return
    const form = new FormData(event.currentTarget)
    const name = edit.debt ? null : String(form.get('name') ?? '').trim()
    const phone = edit.debt ? null : String(form.get('phone') ?? '').trim() || null
    const amount = isClose ? edit.debt?.balance ?? 0 : Number(form.get('amount'))
    if (name === '' || !Number.isSafeInteger(amount) || amount < 1 || amount > 500_000_000) {
      setError('Проверьте имя и сумму в целых сумах.')
      return
    }
    const signature = JSON.stringify([name, phone, amount])
    if (request.current?.signature !== signature) request.current = { signature, entryId: uuidv4(), debtId: edit.debt?.id ?? uuidv4() }
    setSaving(true)
    setError('')
    try {
      await rpc('pos_debt_apply', {
        p_token: token, p_entry_id: request.current.entryId, p_debt_id: request.current.debtId,
        p_kind: edit.kind, p_amount: amount, p_name: name, p_phone: phone,
      })
      onSave()
    } catch (cause) {
      const message = String(cause)
      if (/debt_balance_changed|invalid_debt_balance/.test(message)) {
        setError('Остаток изменился. Закройте форму и обновите список.')
      } else setError('Сохранение не подтверждено. Повторите с теми же данными.')
    } finally {
      setSaving(false)
    }
  }
  return (
    <Modal title={edit.debt ? LABEL[edit.kind] : 'Новый долг'} onClose={onCancel} closeDisabled={saving}>
      <form className="grid gap-3" onSubmit={submit}>
        {edit.debt ? <p>{edit.debt.customer_name} · {formatUZS(edit.debt.balance)} сум</p> : <>
          <label className="grid gap-1">Имя<input className="input" name="name" autoComplete="off" maxLength={100} required /></label>
          <label className="grid gap-1">Телефон (необязательно)<input className="input" name="phone" type="tel" autoComplete="off" maxLength={40} /></label>
        </>}
        {!isClose && <label className="grid gap-1">Сумма, сум<input className="input" name="amount" type="number" inputMode="numeric" min={1} max={edit.kind === 'payment' ? edit.debt?.balance : 500_000_000} step={1} required /></label>}
        {isClose && <p>Подтвердите полное погашение.</p>}
        {error && <p className="banner banner-danger" role="alert">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className="btn" disabled={saving} onClick={onCancel}>Отмена</button>
          <button type="submit" className="btn btn-primary" disabled={saving || !online}>{saving ? 'Сохраняем…' : 'Подтвердить'}</button>
        </div>
      </form>
    </Modal>
  )
}

function DebtHistory({ debt, token, onClose }: { debt: Debt; token: string; onClose: () => void }) {
  const [entries, setEntries] = useState<Entry[] | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let active = true
    rpc<Entry[]>('pos_debt_history', { p_token: token, p_debt_id: debt.id }).then(
      (rows) => { if (active) setEntries(rows) },
      () => { if (active) setFailed(true) },
    )
    return () => { active = false }
  }, [debt.id, token])
  return (
    <Modal title={`${debt.customer_name} · История`} onClose={onClose}>
      <div className="grid gap-3">
        {failed ? <p role="alert">Не удалось загрузить историю.</p> : !entries ? <p role="status">Загружаем…</p> : (
          <ul className="grid gap-2">{entries.map((entry) => (
            <li key={entry.id}>
              <strong>{ENTRY[entry.kind]} · {formatUZS(entry.amount)} сум</strong>
              <div className="muted">{stamp.format(new Date(entry.occurred_at))} · {entry.staff_name} · остаток {formatUZS(entry.balance_after)} сум</div>
            </li>
          ))}</ul>
        )}
        <button type="button" className="btn justify-self-end" onClick={onClose}>Готово</button>
      </div>
    </Modal>
  )
}
