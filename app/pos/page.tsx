'use client'
import { useEffect } from 'react'
import { PosRoot } from '@/features/pos/PosApp'

export default function PosPage() {
  useEffect(() => {
    if (process.env.NODE_ENV !== 'production' || !navigator.serviceWorker) return
    let alive = true
    const channel = new MessageChannel()
    channel.port1.onmessage = ({ data }) => {
      if (alive && data?.ready) document.documentElement.dataset.posOffline = 'ready'
      channel.port1.close()
    }
    void navigator.serviceWorker.register('/pos-offline.js', { scope: '/pos' })
      .then(() => navigator.serviceWorker.ready)
      .then((registration) => {
        if (!alive) return
        registration.active?.postMessage({
          type: 'prepare-pos',
          assets: performance.getEntriesByType('resource').map((entry) => entry.name),
        }, [channel.port2])
      })
      .catch(() => channel.port1.close())
    return () => { alive = false; channel.port1.close() }
  }, [])
  return <PosRoot />
}
