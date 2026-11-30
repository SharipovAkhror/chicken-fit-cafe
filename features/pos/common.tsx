'use client'
import { Cloud, CloudOff, Delete, RefreshCw, TriangleAlert, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useSyncState, getEngine } from '@/features/app/runtime'
import { retryBlocked } from '@/data/outbox'
import { getDb } from '@/data/local-db'
import { formatUZS } from '@/domain/money'
import type { KeyboardEvent, ReactNode } from 'react'

export function Money({ v, className }: { v: number; className?: string }) {
  return <span className={className}>{formatUZS(v)}<span className="muted" style={{ fontSize: '.8em' }}>&nbsp;сум</span></span>
}

export function OrderConflictNotice() {
  const { orderConflict } = useSyncState()
  if (!orderConflict) return null
  return (
    <div className="notices">
      <div className="banner banner-danger flex flex-wrap items-center justify-between gap-2" role="alert">
        <span>{orderConflict}</span>
        <button className="btn" onClick={getEngine().dismissOrderConflict}>Понятно</button>
      </div>
    </div>
  )
}

/** Состояние синхронизации. compact — только значок (телефон), текст остаётся в aria-label/title. */
export function SyncBadge({ compact = false }: { compact?: boolean }) {
  const s = useSyncState()
  const className = compact ? 'chip sync-icon' : 'chip'
  if (s.orderConflict) {
    return (
      <span className={className} style={{ color: 'var(--danger)' }} aria-label="Заказ требует сверки" title="Заказ требует сверки">
        <TriangleAlert size={16} aria-hidden />
        {!compact && <span>Нужна сверка</span>}
      </span>
    )
  }
  if (s.configured && s.blocked > 0) {
    const label = `Ошибка синхронизации (${s.blocked}). Повторить`
    return (
      <button className={className} style={{ color: 'var(--danger)' }} onClick={() => retryBlocked(getDb()).then(() => getEngine().sync())}
        aria-label={label} title={label}>
        <TriangleAlert size={16} aria-hidden />{!compact && <span>{label}</span>}
      </button>
    )
  }
  const [Icon, color, label] = !s.configured ? [CloudOff, 'var(--warning)', 'Только локально']
    : !s.online || s.lastError ? [CloudOff, 'var(--warning)', `Офлайн${s.pending ? ` · в очереди ${s.pending}` : ''}`]
    : s.pending > 0 || s.syncing ? [RefreshCw, 'var(--info)', `Отправка${s.pending ? ` · ${s.pending}` : ''}`]
    : !s.lastSyncAt ? [RefreshCw, 'var(--info)', 'Проверяем связь']
    : [Cloud, 'var(--success)', 'Синхронизировано']
  return (
    <span className={className} role="status" style={{ color }} aria-label={compact ? label : undefined} title={label}>
      <Icon size={16} aria-hidden />{!compact && <span>{label}</span>}
    </span>
  )
}

/** Диалог: появление 180 мс; на телефоне — нижний лист. Закрытие крестиком/фоном/Esc — с короткой анимацией (140 мс). */
export function Modal({ title, onClose, children, width = 520, closeDisabled = false }: { title: string; onClose: () => void; children: ReactNode; width?: number; closeDisabled?: boolean }) {
  const [closing, setClosing] = useState(false)
  const dialog = useRef<HTMLDivElement>(null)
  const close = () => { if (closing || closeDisabled) return; setClosing(true); setTimeout(onClose, 140) }
  useEffect(() => {
    const el = dialog.current
    const opener = document.activeElement
    if (!el || el.contains(opener)) return
    el.focus({ preventScroll: true })
    return () => { if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true }) }
  }, [])
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      close()
    }
    if (e.key !== 'Tab') return
    const controls = [...e.currentTarget.querySelectorAll<HTMLElement>('button, input, textarea, select, a[href], [tabindex]')]
      .filter((el) => el.tabIndex >= 0 && !el.matches(':disabled') && el.getClientRects().length > 0)
    const first = controls[0]
    const last = controls.at(-1)
    if (e.shiftKey && (document.activeElement === first || document.activeElement === e.currentTarget)) {
      e.preventDefault()
      last?.focus()
    } else if (!e.shiftKey && (document.activeElement === last || !first)) {
      e.preventDefault()
      first?.focus()
    }
  }
  return (
    <div className={`scrim${closing ? ' is-closing' : ''}`} role="dialog" aria-modal="true" aria-label={title} onClick={close}>
      <div className="dialog" ref={dialog} tabIndex={-1} onKeyDown={onKeyDown} style={{ maxWidth: width }} onClick={(e) => e.stopPropagation()}>
        <div className="dialog-head flex items-center justify-between gap-2">
          <h2 className="text-xl font-bold">{title}</h2>
          <button className="btn btn-ghost btn-icon" disabled={closeDisabled} onClick={close} aria-label="Закрыть"><X size={20} /></button>
        </div>
        {children}
      </div>
    </div>
  )
}

export function Numpad({ value, onChange, presets }: { value: string; onChange: (v: string) => void; presets?: number[] }) {
  const press = (k: string) => {
    if (k === '⌫') onChange(value.slice(0, -1))
    else if (k === 'C') onChange('')
    else if (value.length < 9) onChange((value + k).replace(/^0+(?=\d)/, ''))
  }
  return (
    <div>
      {presets && (
        <div className="grid grid-cols-4 gap-2 mb-2">
          {presets.map((p) => <button key={p} className="btn" onClick={() => onChange(String(p))}>{formatUZS(p)}</button>)}
        </div>
      )}
      <div className="grid grid-cols-3 gap-2">
        {['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', '⌫'].map((k) => (
          <button key={k} className="btn numkey" onClick={() => press(k)} aria-label={k === '⌫' ? 'Стереть' : undefined}>{k === '⌫' ? <Delete size={24} /> : k}</button>
        ))}
      </div>
    </div>
  )
}
