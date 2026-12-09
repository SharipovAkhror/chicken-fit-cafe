'use client'
import { useEffect, useState } from 'react'
import { LayoutGrid, ChefHat, CalendarClock, ChartNoAxesColumnIncreasing, LogOut, ListOrdered, Utensils, Menu, Settings, NotebookPen } from 'lucide-react'
import { useRuntime, useTheme, RuntimeProvider } from '@/features/app/runtime'
import { isActive, isKitchenVisible, type Order } from '@/domain/order'
import { KitchenView } from '@/features/kitchen/KitchenView'
import { useRescueImport } from '@/features/rescue/useRescueImport'
import { RescueBanner } from '@/features/rescue/RescuePanel'
import { SettingsView } from './SettingsView'
import { PinLogin } from './PinLogin'
import { TablesView } from './TablesView'
import { OrderView } from './OrderView'
import { ShiftConflictNotices, ShiftView } from './ShiftView'
import { ReportsView } from './ReportsView'
import { DeliveryDesk } from './DeliveryDesk'
import { DebtsView } from './DebtsView'
import { HistoryView } from './HistoryView'
import { MenuAdminView } from './MenuAdminView'
import { OperatorSyncNotice, SyncBadge, SyncSignInNotice } from './common'
import { PosClock } from './PosClock'
import { PrintArea } from './print'
import { UpdateBanner } from './UpdateBanner'
import { Toaster, toast } from './toast'
import type { Paper } from './receipt-v1'
import { useLiveQuery } from 'dexie-react-hooks'
import { newOrder } from './actions'
import { inter } from '@/features/ui/font'
import { useActiveOrders, useOpenShift } from './useData'
import { useOperationalShift } from './shifts'

type Tab = 'tables' | 'history' | 'kitchen' | 'menu' | 'shift' | 'reports' | 'debts' | 'settings'

export function PosRoot({ kitchenOnly = false }: { kitchenOnly?: boolean }) {
  return (
    <RuntimeProvider>
      <Themed>{kitchenOnly ? <KitchenGate /> : <Gate />}</Themed>
    </RuntimeProvider>
  )
}

function Themed({ children }: { children: React.ReactNode }) {
  const [theme] = useTheme()
  return <div className={`pos ${inter.variable}`} data-theme={theme}>{children}</div>
}

function Gate() {
  const { ready, session } = useRuntime()
  if (!ready) return null
  return session ? <PosApp /> : <><SyncSignInNotice /><PinLogin /></>
}
function KitchenGate() {
  const { ready, session, logout } = useRuntime()
  if (!ready) return null
  if (!session) return <><SyncSignInNotice /><PinLogin kitchen /></>
  return (
    <div className="min-h-dvh flex flex-col">
      <header className="page-head">
        <h1 className="page-title flex items-center gap-3"><img src="/pos-mark.svg" alt="" width={32} height={32} />Кухня</h1>
        <div className="page-head-actions"><SyncBadge compact /><PosClock fullscreen /><button className="btn btn-ghost btn-icon" onClick={logout} aria-label="Выйти"><LogOut size={18} aria-hidden /></button></div>
      </header>
      <KitchenView />
      <Toaster />
    </div>
  )
}

/** Ширина ленты, выбранная в v1 (chickenfit-pos-paper-width), — только чтение. На кассе кафе было 80mm. */
function legacyPaper(): Paper {
  try { const v = typeof window !== 'undefined' ? window.localStorage.getItem('chickenfit-pos-paper-width') : null; if (v === '58mm' || v === '80mm') return v } catch {}
  return '80mm'
}

function useMedia(q: string) {
  const [c, setC] = useState(false)
  useEffect(() => {
    const m = window.matchMedia(q)
    const f = () => setC(m.matches)
    f()
    m.addEventListener('change', f)
    return () => m.removeEventListener('change', f)
  }, [q])
  return c
}

const TITLE: Record<Tab, string> = { tables: 'Столы', history: 'Заказы', kitchen: 'Кухня', menu: 'Меню', shift: 'Смена', reports: 'Отчёты', debts: 'Долги', settings: 'Настройки' }
const hhmm = (iso: string) => new Date(iso).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Samarkand' })

function PosApp() {
  const { session, logout, deviceId, db } = useRuntime()
  const role = session?.staff.role
  const [tab, setTab] = useState<Tab>(role === 'kitchen' ? 'kitchen' : 'tables')
  const [current, setCurrent] = useState<Order | null>(null)
  const [more, setMore] = useState(false)
  // ширина ленты: выбор на устройстве; по умолчанию — как в v1 на этом устройстве (ключ v1 только читаем), иначе 80 мм
  const paperPref = useLiveQuery(() => db.kv.get('pref:paper'), [db])
  const [paperSel, setPaperSel] = useState<Paper | null>(null)
  const paper: Paper = paperSel ?? (paperPref?.value as Paper | undefined) ?? legacyPaper()
  const setPaper = (p: Paper) => { setPaperSel(p); void db.kv.put({ key: 'pref:paper', value: p }) }
  const orders = useActiveOrders() ?? []
  const shift = useOpenShift()
  useOperationalShift()
  const rescue = useRescueImport()
  const compact = useMedia('(max-width: 719px), (max-width: 900px) and (orientation: landscape)')
  const narrowHeader = useMedia('(max-width: 1040px)')
  const isAdmin = role === 'admin'

  const openTable = (tableId: string) => {
    // открытый (неоплаченный) заказ стола; оплаченные закрыты — стол свободен для нового заказа
    const existing = orders.find((o) => o.type === 'dine_in' && o.tableId === tableId && isActive(o))
    setCurrent(existing ?? newOrder({ type: 'dine_in', tableId, cashierName: session!.staff.name, shiftId: shift?.id, deviceId: deviceId! }))
  }
  const go = (t: Tab) => { setTab(t); setCurrent(null); setMore(false) }
  const tabs: Array<{ id: Tab; label: string; icon: React.ReactNode; show: boolean; primary?: boolean }> = [
    { id: 'tables', label: 'Столы', icon: <LayoutGrid size={22} />, show: role !== 'kitchen', primary: true },
    { id: 'kitchen', label: 'Кухня', icon: <ChefHat size={22} />, show: true, primary: true },
    { id: 'history', label: 'Заказы', icon: <ListOrdered size={22} />, show: role !== 'kitchen', primary: true },
    { id: 'shift', label: 'Смена', icon: <CalendarClock size={22} />, show: role !== 'kitchen', primary: true },
    { id: 'menu', label: 'Меню', icon: <Utensils size={22} />, show: role !== 'kitchen' },
    { id: 'reports', label: 'Отчёты', icon: <ChartNoAxesColumnIncreasing size={22} />, show: isAdmin },
    { id: 'debts', label: 'Долги', icon: <NotebookPen size={22} />, show: role !== 'kitchen' },
    { id: 'settings', label: 'Настройки', icon: <Settings size={22} />, show: true },
  ]
  const shown = tabs.filter((t) => t.show)
  const kitchenOrders = orders.filter((order) => isKitchenVisible(order) && order.items.some((item) => item.isKitchen)).length
  const navBtn = (t: (typeof tabs)[number]) => (
    <button key={t.id} className="rail-btn" aria-current={tab === t.id && !current ? 'page' : undefined} onClick={() => go(t.id)}>
      {t.icon}<span className="rail-label">{t.label}</span>
      {t.id === 'kitchen' && kitchenOrders > 0 && <span className="rail-count" aria-hidden>{kitchenOrders}</span>}
    </button>
  )
  const bottom = shown.length > 5 ? shown.filter((t) => t.primary) : shown
  const extra = shown.filter((t) => !bottom.includes(t))
  const shiftChip = role === 'kitchen' || tab === 'shift' ? null : shift
    ? <button className="chip chip-ok" onClick={() => go('shift')}>{compact ? `С ${hhmm(shift.openedAt)}` : `Смена${shift.number ? ` №${shift.number}` : ''} с ${hhmm(shift.openedAt)}`}</button>
    : shift === null ? <button className="chip" onClick={() => go('shift')}>Смена</button> : null

  return (
    <div className="shell">
      {!compact && (
        <nav className="app-rail" aria-label="Разделы">
          <img src="/pos-mark.svg" alt="Chicken Fit" width={40} height={40} className="rail-logo" />
          <div className="rail-items">{shown.map(navBtn)}</div>
          <button className="rail-user" onClick={logout} title={session?.staff.name} aria-label={`Выйти (${session?.staff.name})`}>
            <LogOut size={20} aria-hidden />
            <span>Выйти</span>
          </button>
        </nav>
      )}
      <div className="shell-main">
        <header className="page-head">
          {compact && <img className="page-head-logo" src="/pos-mark.svg" alt="" width={32} height={32} />}
          <div className="min-w-0 flex-1">
            <h1 className="page-title">{current ? 'Заказ' : TITLE[tab]}</h1>
          </div>
          <div className="page-head-actions">
            {!current && shiftChip}
            {role !== 'kitchen' && <DeliveryDesk onOpenOrder={current ? undefined : setCurrent} />}
            <SyncBadge compact={narrowHeader} />
            <PosClock fullscreen />
          </div>
        </header>
        <main className="shell-content" style={{ minWidth: 0 }}>
          <OperatorSyncNotice />
          {role !== 'kitchen' && <ShiftConflictNotices />}
          {!current && (
            <div className="notices empty:hidden">
              <RescueBanner r={rescue} />
              <UpdateBanner />
            </div>
          )}
          {current ? (
            <OrderView key={current.id} initial={current} compact={compact} onBack={(m?: string) => { setCurrent(null); if (m) toast(m) }} />
          ) : tab === 'tables' ? (
            <TablesView orders={orders} onOpenTable={openTable} onOpenOrder={setCurrent}
              onNew={(type) => setCurrent(newOrder({ type, cashierName: session!.staff.name, shiftId: shift?.id, deviceId: deviceId! }))} />
          ) : tab === 'history' ? <HistoryView onOpen={setCurrent} /> : tab === 'menu' ? <MenuAdminView isAdmin={isAdmin} canEdit={isAdmin || role === 'cashier'} /> : tab === 'kitchen' ? <KitchenView />
            : tab === 'shift' ? <ShiftView /> : tab === 'reports' ? <ReportsView /> : tab === 'debts' ? <DebtsView /> : <SettingsView paper={paper} setPaper={setPaper} rescue={rescue} />}
        </main>
        {compact && !current && (
          <nav className="bottom-nav" aria-label="Разделы">
            {bottom.map(navBtn)}
            {extra.length > 0 && (
              <button className="rail-btn" aria-expanded={more} aria-current={extra.some((t) => t.id === tab) ? 'page' : undefined} onClick={() => setMore(!more)}><Menu size={22} /><span>Ещё</span></button>
            )}
          </nav>
        )}
        {more && (
          <div className="scrim" onClick={() => setMore(false)}>
            <div className="dialog" style={{ maxWidth: 420 }} role="menu" aria-label="Ещё разделы" onClick={(e) => e.stopPropagation()}>
              <div className="grid gap-2">
                {extra.map((t) => <button key={t.id} role="menuitem" className="btn btn-lg justify-start" onClick={() => go(t.id)}>{t.icon}{t.label}</button>)}
                <button role="menuitem" className="btn btn-lg justify-start" onClick={logout}><LogOut size={20} aria-hidden />Выйти</button>
              </div>
            </div>
          </div>
        )}
      </div>
      <PrintArea paper={paper} shiftNumber={shift?.number} />
      <Toaster />
    </div>
  )
}
