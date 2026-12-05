'use client'
import { Delete, Eye, EyeOff } from 'lucide-react'
import { useState } from 'react'
import { useRuntime } from '@/features/app/runtime'
import { PosClock } from './PosClock'

export function PinLogin({ kitchen = false }: { kitchen?: boolean }) {
  const { login } = useRuntime()
  const [pin, setPin] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [showPin, setShowPin] = useState(false)
  const submit = async () => {
    if (pin.length < 4 || busy) return
    setBusy(true)
    const e = await login(pin)
    setBusy(false)
    setErr(e)
    if (e) { setPin(''); setShowPin(false) }
  }
  const update = (value: string) => {
    setErr(null)
    setPin(value.replace(/\D/g, '').slice(0, 8))
  }
  return (
    <main className="login">
      <div className="login-frame">
        <div className="login-identity">
          <img src="/pos-mark.svg" alt="" width={104} height={104} />
          <p>Chicken Fit</p>
        </div>
        <form className="login-card" onSubmit={(event) => { event.preventDefault(); void submit() }}>
          <header className="login-heading">
            <div>
              {process.env.NEXT_PUBLIC_CHICKENFIT_LOCAL_PREVIEW === '1' && <p className="login-context">Тестовая версия</p>}
              <h1 className="login-title">{kitchen ? 'Вход на кухню' : 'Вход в кассу'}</h1>
            </div>
            <PosClock />
          </header>
          <div className="login-field">
            <label htmlFor="staff-pin">PIN сотрудника</label>
            <div className="login-pin">
              <input id="staff-pin" className="input" type={showPin ? 'text' : 'password'} inputMode="numeric"
                autoComplete="off" maxLength={8} aria-invalid={!!err} aria-describedby={err ? 'login-error' : undefined}
                value={pin} onChange={(event) => update(event.target.value)} readOnly={busy} />
              <button type="button" className="btn btn-ghost btn-icon" aria-label="Показать PIN" aria-pressed={showPin}
                onClick={() => setShowPin((value) => !value)}>
                {showPin ? <EyeOff size={20} aria-hidden /> : <Eye size={20} aria-hidden />}
              </button>
            </div>
          </div>
          {err && <div id="login-error" className="banner banner-danger" role="alert">{err}</div>}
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
      </div>
    </main>
  )
}
