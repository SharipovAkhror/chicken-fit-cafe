'use client'
/** Аварийный экспорт без PIN: снимок старой кассы + локальные данные v2 в JSON-файл. */
import { useEffect, useState } from 'react'
import '@/features/ui/pos.css'
import { inter } from '@/features/ui/font'
import { getDb, getDeviceId } from '@/data/local-db'
import { captureAndStore } from '@/features/rescue/rescue'
import { buildBackup, backupFilename, downloadJson } from '@/features/rescue/backup'

export default function BackupPage() {
  const [info, setInfo] = useState<string>('Подготовка…')
  useEffect(() => {
    ;(async () => {
      const db = getDb()
      const row = await captureAndStore(db, window.localStorage, await getDeviceId(db))
      const b = await buildBackup(db)
      setInfo(`Заказы ${b.v2.orders.length} · Смены ${b.v2.shifts.length} · Товары ${b.v2.menu?.length ?? 0} · В очереди ${b.v2.outbox.length} · Снимки старой кассы ${b.legacySnapshots.length}${row ? ` (${Math.round(row.snapshot.sizeBytes / 1024)} КБ)` : ''}`)
    })().catch((e) => setInfo(`Ошибка: ${e.message}`))
  }, [])
  return (
    <div className={`${inter.variable} pos min-h-dvh flex items-center justify-center p-4`}>
      <div className="panel p-6 grid gap-4" style={{ maxWidth: 520 }}>
        <h1 className="text-2xl font-bold">Бэкап данных кассы</h1>
        <p className="muted">{info}</p>
        <button className="btn btn-lg btn-primary" onClick={async () => downloadJson(await buildBackup(getDb()), backupFilename())}>Скачать файл бэкапа</button>
        <a className="btn" href="/pos">Открыть кассу</a>
      </div>
    </div>
  )
}
