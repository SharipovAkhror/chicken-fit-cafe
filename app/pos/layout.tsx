import type { Metadata, Viewport } from 'next'
import { posIcons } from '@/features/ui/pos-icons'
import '@/features/ui/pos.css'

export const metadata: Metadata = {
  title: 'Касса · Chicken Fit',
  description: 'Рабочий экран сотрудников кафе Chicken Fit.',
  robots: 'noindex, nofollow',
  manifest: '/pos.webmanifest',
  icons: posIcons,
  openGraph: { title: 'Касса · Chicken Fit', description: 'Рабочий экран сотрудников кафе Chicken Fit.', type: 'website' },
  appleWebApp: { capable: true, title: 'Касса', statusBarStyle: 'default' },
}
export const viewport: Viewport = { themeColor: '#F7F2E8', width: 'device-width', initialScale: 1 }

export default function PosLayout({ children }: { children: React.ReactNode }) {
  return <div className="select-none">{children}</div>
}
