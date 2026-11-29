'use client'
import { Delete } from 'lucide-react'
import { useState } from 'react'
import { useRuntime } from '@/features/app/runtime'
import { PosClock } from './PosClock'

export function PinLogin({ kitchen = false }: { kitchen?: boolean }) {
  const { login } = useRuntime()
  const [pin, setPin] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const submit = async () => {
    if (pin.length < 4 || busy) return
    setBusy(true)
    const e = await login(pin)
    setBusy(false)
    setErr(e)
    if (e) setPin('')
  }
  const update = (value: string) => {
    setErr(null)
    setPin(value.replace(/\D/g, '').slice(0, 8))
  }
  return (
    <main className="login">
      <form className="login-card panel w-full" onSubmit={(event) => { event.preventDefault(); void submit() }}>
        <header className="login-heading">
          <img src="/pos-mark.svg" alt="" width={44} height={44} />
          <PosClock />
        </header>
        <div>
          <h1 className="login-title">{kitchen ? 'Кухня' : 'Касса'} Chicken Fit</h1>
          {process.env.NEXT_PUBLIC_CHICKENFIT_LOCAL_PREVIEW === '1' && <p className="muted">Тестовая версия</p>}
        </div>
        <label className="login-field">
          PIN сотрудника
          <input className="input" type="password" inputMode="numeric" autoComplete="off" maxLength={8}
            value={pin} onChange={(event) => update(event.target.value)} readOnly={busy} />
        </label>
        {err && <div className="banner banner-danger" role="alert">{err}</div>}
        <div className="grid grid-cols-3 gap-2" aria-label="Цифровая клавиатура" role="group">
          {['1', '2', '3', '4', '5', '6', '7', '8', '9', '⌫', '0', 'OK'].map((k) => (
            <button key={k} type={k === 'OK' ? 'submit' : 'button'} className={`btn numkey${k === 'OK' ? ' btn-primary' : ''}`}
              disabled={busy || (k === 'OK' && pin.length < 4)}
              onClick={k === 'OK' ? undefined : () => update(k === '⌫' ? pin.slice(0, -1) : pin + k)}
              aria-label={k === '⌫' ? 'Стереть' : undefined}>
              {k === 'OK' ? (busy ? 'Вход…' : 'Войти') : k === '⌫' ? <Delete size={24} aria-hidden /> : k}
            </button>
          ))}
        </div>
      </form>
    </main>
  )
}
