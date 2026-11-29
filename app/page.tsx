import { MenuPage } from '@/components/menu/menu-page'
import { guestMenuMetadata } from '@/lib/menu-metadata'

export const metadata = guestMenuMetadata('ru', 'Chicken Fit — меню', 'Меню Chicken Fit: курица в слоёном тесте. Самарканд.')

/** Адрес из QR-кода. Русский — язык по умолчанию, без редиректов. */
export default function Page() {
  return <MenuPage locale="ru" />
}
