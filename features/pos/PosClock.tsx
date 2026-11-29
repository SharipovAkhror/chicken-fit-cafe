'use client'

import { Maximize, Minimize } from 'lucide-react'
import { useEffect, useState } from 'react'
import { toast } from './toast'
import { useNow } from './Insights'

const samarkandTime = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Asia/Samarkand', hour: '2-digit', minute: '2-digit', second: '2-digit',
})

export function PosClock({ fullscreen = false }: { fullscreen?: boolean }) {
  const now = useNow(1000)
  const [screen, setScreen] = useState<'window' | 'full' | null>(null)

  useEffect(() => {
    if (!fullscreen || !document.fullscreenEnabled) return
    const update = () => setScreen(document.fullscreenElement ? 'full' : 'window')
    update()
    document.addEventListener('fullscreenchange', update)
    return () => document.removeEventListener('fullscreenchange', update)
  }, [fullscreen])

  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen()
      else await document.documentElement.requestFullscreen()
    } catch {
      toast('Браузер не переключил полноэкранный режим')
    }
  }

  const label = screen === 'full' ? 'Выйти из полноэкранного режима' : 'На весь экран'
  return (
    <div className="pos-clock">
      <time dateTime={new Date(now).toISOString()} title="Время в Самарканде">{samarkandTime.format(now)}</time>
      {screen && (
        <button className="btn btn-ghost btn-icon fullscreen-button" type="button" onClick={() => void toggleFullscreen()} aria-label={label} title={label}>
          {screen === 'full' ? <Minimize size={19} aria-hidden /> : <Maximize size={19} aria-hidden />}
        </button>
      )}
    </div>
  )
}
