'use client'

import { useEffect } from 'react'
import { rpc } from '@/data/api'
import type { LocalDb } from '@/data/local-db'
import { shiftFromRow } from '@/data/mappers'
import { businessDate } from '@/domain/order'
import { getEngine, useRuntime } from '@/features/app/runtime'

export async function cacheShiftRows(db: LocalDb, rows: Record<string, unknown>[]) {
  await db.transaction('rw', db.shifts, db.outbox, async () => {
    for (const row of rows) {
      const shift = shiftFromRow(row)
      if (await db.outbox.where('entityId').equals(shift.id).count()) continue
      const local = await db.shifts.get(shift.id)
      if ((local?.version ?? 0) > (shift.version ?? 0)) continue
      await db.shifts.put(shift)
    }
  })
}

const scheduledSlot = (now: number) => {
  const date = businessDate(new Date(now).toISOString())
  const localHour = new Date(now + 5 * 3600_000).getUTCHours()
  return `${date}:${localHour < 6 ? 'night' : localHour < 17 ? 'day' : localHour < 23 ? 'service' : 'closing'}`
}

export function useOperationalShift() {
  const { db, session } = useRuntime()
  const token = session?.staff.role === 'kitchen' ? undefined : session?.token
  useEffect(() => {
    if (!token) return
    let active = true
    let running = false
    let lastSlot = ''
    let failedAt = 0
    const update = async () => {
      const now = Date.now()
      const slot = scheduledSlot(now)
      if (!active || running || lastSlot === slot || !navigator.onLine || now - failedAt < 60_000) return
      running = true
      try {
        await getEngine().sync()
        const rows = await rpc<Record<string, unknown>[]>('pos_roll_shift', { p_token: token })
        if (active) await cacheShiftRows(db, rows)
        const awaitingSync = await db.outbox.filter((entry) => !entry.blocked &&
          (entry.kind === 'order.upsert' || entry.kind === 'shift.upsert')).count()
        if (!awaitingSync) lastSlot = slot
        else failedAt = Date.now()
      } catch {
        failedAt = Date.now()
      } finally {
        running = false
      }
    }
    const tick = () => { void update() }
    const timer = window.setInterval(tick, 20_000)
    const reconnect = () => { lastSlot = ''; failedAt = 0; tick() }
    window.addEventListener('online', reconnect)
    document.addEventListener('visibilitychange', tick)
    tick()
    return () => {
      active = false
      window.clearInterval(timer)
      window.removeEventListener('online', reconnect)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [db, token])
}
