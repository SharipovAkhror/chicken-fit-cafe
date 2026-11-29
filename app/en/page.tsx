import { MenuPage } from '@/components/menu/menu-page'
import { guestMenuMetadata } from '@/lib/menu-metadata'

export const metadata = guestMenuMetadata('en', 'Chicken Fit — menu', 'Chicken Fit menu: chicken in flaky pastry. Samarkand.')

export default function Page() {
  return <MenuPage locale="en" />
}
