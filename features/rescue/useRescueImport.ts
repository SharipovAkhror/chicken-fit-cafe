'use client'
/** После входа по PIN: импорт legacy-данных и сверка. */
import { useEffect, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import menu from '@/content/menu.json'
import { useRuntime, getEngine, api } from '@/features/app/runtime'
import { enqueueImport, uploadPending, verifyImport } from './rescue'
import type { ParseReport } from './parse'

export type RescueView = { sha: string; report?: ParseReport; verify?: Awaited<ReturnType<typeof verifyImport>>; uploaded: boolean; uploadError?: string | null }

export function useRescueImport(): RescueView | null {
  const { db, session, deviceId } = useRuntime()
  const rows = useLiveQuery(() => db.rescue.orderBy('capturedAt').reverse().toArray(), [db])
  const latest = rows?.[0]
  const verify = latest?.verify as RescueView['verify']
  const checkedReceipts = !!verify?.receipts
  const [tick, setTick] = useState(0)

  useEffect(() => {
    if (!session || !latest || !deviceId) return
    let alive = true
    ;(async () => {
      try {
        await uploadPending(db, api)
        if (!latest.enqueuedAt) {
          await enqueueImport(db, latest.sha256, { baseMenu: menu as never, deviceId })
          getEngine().kick(50)
        }
        await getEngine().sync()
        const pending = await db.outbox.filter((r) => r.kind.startsWith('legacy.')).count()
        if (pending === 0 && !checkedReceipts) await verifyImport(db, api, session.token, latest.sha256)
      } catch (e) {
        console.error('[rescue] import', e)
      }
      if (alive && !checkedReceipts) setTimeout(() => alive && setTick((t) => t + 1), 20_000)
    })()
    return () => { alive = false }
  }, [db, session, latest?.sha256, latest?.enqueuedAt, checkedReceipts, deviceId, tick]) // eslint-disable-line react-hooks/exhaustive-deps

  if (!latest) return null
  return {
    sha: latest.sha256,
    report: latest.report as ParseReport | undefined,
    verify,
    uploaded: !!latest.uploadedAt,
    uploadError: latest.uploadError,
  }
}
