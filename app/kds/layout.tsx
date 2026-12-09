import type { Metadata } from 'next'
import { posIcons } from '@/features/ui/pos-icons'
import '@/features/ui/pos.css'

export const metadata: Metadata = {
  title: 'Кухня · Chicken Fit',
  description: 'Кухонный экран сотрудников кафе Chicken Fit.',
  robots: 'noindex, nofollow',
  icons: posIcons,
  openGraph: { title: 'Кухня · Chicken Fit', description: 'Кухонный экран сотрудников кафе Chicken Fit.', type: 'website' },
}
export default function KdsLayout({ children }: { children: React.ReactNode }) {
  return <div className="select-none">{children}</div>
}
