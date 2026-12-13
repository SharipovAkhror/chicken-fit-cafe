'use client'
import { useRef, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { useRuntime } from '@/features/app/runtime'
import { PAYMENT_LABEL, requiredPaymentMethod, type Order, type PaymentMethod } from '@/domain/order'
import { formatUZS } from '@/domain/money'
import { orderAmountAllowed, ORDER_AMOUNT_ERROR } from '@/domain/cart'
import { Banknote, Check, ChefHat, Printer, Smartphone } from 'lucide-react'
import { Modal, Money, Numpad } from './common'

export function PaymentDialog({ order, prepaid = 0, onClose, onPaid, onDiscount }: {
  order: Order; prepaid?: number; onClose: () => void
  onPaid: (method: PaymentMethod, cash: number | null, print: { receipt: boolean; kitchen: boolean }, sendKitchen: boolean) => Promise<void>
  onDiscount?: (percent: number) => void
}) {
  const { db } = useRuntime()
  const shiftClosed = useLiveQuery(async () => !!(prepaid && order.shiftId &&
    (await db.shifts.get(order.shiftId))?.status === 'closed'), [db, order.shiftId, prepaid])
  const [selectedMethod, setMethod] = useState<PaymentMethod>('cash')
  const requiredMethod = requiredPaymentMethod(order)
  const method = requiredMethod ?? selectedMethod
  // что печатать — выбор кассира, запоминается на устройстве: чек гостю (по умолчанию да), бегунок на кухню (по умолчанию нет)
  const prefs = useLiveQuery(async () => ({ r: (await db.kv.get('pref:printReceipt'))?.value, k: (await db.kv.get('pref:printKitchen'))?.value }), [db])
  const [sel, setSel] = useState<{ receipt?: boolean; kitchen?: boolean }>({})
  const receipt = sel.receipt ?? (prefs?.r as boolean | undefined) ?? true
  const kitchen = sel.kitchen ?? (prefs?.k as boolean | undefined) ?? false
  const hasKitchen = order.items.some((i) => i.isKitchen)
  const canSend = hasKitchen && order.status === 'open'
  const [sendKitchen, setSendKitchen] = useState(false)
  const toggle = (k: 'receipt' | 'kitchen', v: boolean) => { setSel((s) => ({ ...s, [k]: v })); void db.kv.put({ key: k === 'receipt' ? 'pref:printReceipt' : 'pref:printKitchen', value: v }) }
  const [cash, setCash] = useState('')
  const submitting = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const received = Number(cash || 0)
  // возобновлённый заказ: ранее принятое уже в кассе — просим только разницу (или возвращаем излишек)
  const due = order.total - prepaid
  const toPay = Math.max(0, due)
  const change = received - toPay
  const presets = [...new Set([10000, 50000, 100000].map((step) => Math.ceil(toPay / step) * step))].filter((v) => v > toPay)
  const validAmount = orderAmountAllowed(order, method === 'cash' && cash ? received + prepaid : null)
  const ok = validAmount && !shiftClosed && (toPay === 0 || method === 'click_payme' || cash === '' || received >= toPay)
  const confirm = async () => {
    if (submitting.current || !ok) return
    submitting.current = true
    setBusy(true)
    setError(null)
    try {
      await onPaid(method, method === 'cash' && cash ? received : null, { receipt, kitchen: hasKitchen && kitchen }, canSend && sendKitchen)
    } catch {
      submitting.current = false
      setBusy(false)
      setError('Не удалось сохранить оплату в кассе. Проверьте заказ перед повторным подтверждением.')
    }
  }
  return (
    <Modal title={order.number ? `Оплата · заказ №${order.number}` : 'Оплата нового заказа'} onClose={onClose} closeDisabled={busy} width={680}>
      <fieldset className="payment-fields" disabled={busy}>
      <div className="payment-due" aria-live="polite">
        <div><span>{due < 0 ? 'Вернуть гостю' : prepaid ? 'К доплате' : 'К оплате'}</span><Money v={due < 0 ? -due : toPay} className="payment-due-sum" /></div>
        {prepaid > 0 && <div className="payment-prepaid">Итого {formatUZS(order.total)} · ранее оплачено {formatUZS(prepaid)} сум</div>}
      </div>
      {onDiscount && (
        <div className="payment-discount">
          <span>Скидка{order.discountAmount > 0 ? ` −${formatUZS(order.discountAmount)} сум` : ''}</span>
          <div className="seg seg-fill" role="radiogroup" aria-label="Скидка">
            {[0, 5, 10, 15, 20].map((p) => (
              <button key={p} type="button" role="radio" aria-checked={order.discountPercent === p} onClick={() => { onDiscount(p); setCash('') }}>{p ? `${p}%` : 'Нет'}</button>
            ))}
          </div>
        </div>
      )}
      {requiredMethod ? (
        <div className="payment-required">
          {method === 'cash' ? <Banknote size={20} aria-hidden /> : <Smartphone size={20} aria-hidden />}
          <span><strong>{PAYMENT_LABEL[method]}</strong> · способ первой оплаты</span>
        </div>
      ) : (
        <div className="payment-methods" role="radiogroup" aria-label="Способ оплаты">
          {(['cash', 'click_payme'] as const).map((m) => (
            <button key={m} type="button" role="radio" className="btn" aria-checked={method === m} onClick={() => setMethod(m)}>
              {m === 'cash' ? <Banknote size={22} aria-hidden /> : <Smartphone size={22} aria-hidden />}{PAYMENT_LABEL[m]}
              {method === m && <Check size={18} aria-hidden />}
            </button>
          ))}
        </div>
      )}
      {method === 'cash' && toPay > 0 && (
        <div className="payment-tender">
          <div className="payment-cash">
            <label>
              <span>Получено наличными</span>
              <input className="input" inputMode="none" value={cash ? formatUZS(received) : ''} placeholder={formatUZS(toPay)}
                onChange={(e) => setCash(e.target.value.replace(/\D/g, '').slice(0, 9))}
                onKeyDown={(e) => { if (e.key === 'Enter') void confirm() }} />
            </label>
            <div className="payment-presets">
              <button type="button" className="btn" onClick={() => setCash(String(toPay))}>Без сдачи</button>
              {presets.map((p) => <button key={p} type="button" className="btn" onClick={() => setCash(String(p))}>{formatUZS(p)}</button>)}
            </div>
            <div className="payment-change" data-short={!!cash && change < 0 || undefined} aria-live="polite">
              <span>{cash && change < 0 ? 'Не хватает' : 'Сдача'}</span>
              <strong>{formatUZS(cash ? Math.abs(change) : 0)} сум</strong>
            </div>
          </div>
          <Numpad value={cash} onChange={setCash} />
        </div>
      )}
      {method === 'click_payme' && toPay > 0 && <p className="payment-mobile-note">Подтвердите оплату после поступления перевода.</p>}
      {canSend && (
        <label className="payment-kitchen" data-send={sendKitchen || undefined}>
          <ChefHat size={22} aria-hidden />
          <span><strong>Отправить на кухню</strong><small>{sendKitchen ? 'Блюда будут сохранены для экрана кухни.' : 'Эти блюда ещё не отправлены на кухню.'}</small></span>
          <input type="checkbox" checked={sendKitchen} onChange={(e) => setSendKitchen(e.target.checked)} aria-label="Отправить на кухню" />
        </label>
      )}
      <div className="payment-print">
        <label><input type="checkbox" checked={receipt} onChange={(e) => toggle('receipt', e.target.checked)} />
          <Printer size={18} aria-hidden />Печатать чек
        </label>
        {hasKitchen && (
          <label><input type="checkbox" checked={kitchen} onChange={(e) => toggle('kitchen', e.target.checked)} />
            <Printer size={18} aria-hidden />Бегунок на кухню
          </label>
        )}
      </div>
      </fieldset>
      {error && <p role="alert" className="banner banner-danger mt-2">{error}</p>}
      {!validAmount && <p role="alert" className="banner banner-danger mt-2">{ORDER_AMOUNT_ERROR}</p>}
      {shiftClosed && <p role="status" className="banner banner-warn mt-2">Исходная смена закрыта. Подтвердите возврат через отмену заказа и оформите новый заказ.</p>}
      <div className="payment-submit">
        <button className="btn btn-lg btn-primary w-full" disabled={!ok || busy} onClick={() => void confirm()}>
          <Check size={20} aria-hidden />{busy ? 'Сохраняем оплату…' : canSend && sendKitchen ? 'Оплатить и отправить' : 'Оплачено'}
        </button>
      </div>
    </Modal>
  )
}
