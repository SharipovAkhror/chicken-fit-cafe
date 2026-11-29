import { MenuPage } from '@/components/menu/menu-page'
import { guestMenuMetadata } from '@/lib/menu-metadata'

export const metadata = guestMenuMetadata('uz', 'Chicken Fit — menyu', 'Chicken Fit menyusi: qatlama xamirdagi tovuq. Samarqand.')

export default function Page() {
  return <MenuPage locale="uz" />
}
