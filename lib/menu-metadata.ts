import type { Metadata } from 'next'

const site = new URL('https://chicken-fit-cafe.vercel.app')
const languagePaths = { ru: '/', uz: '/uz', en: '/en' } as const
const socialLocales = { ru: 'ru_UZ', uz: 'uz_UZ', en: 'en_US' } as const

export function guestMenuMetadata(locale: keyof typeof languagePaths, title: string, description: string): Metadata {
  const path = languagePaths[locale]
  return {
    metadataBase: site,
    title,
    description,
    alternates: { canonical: path, languages: { ...languagePaths, 'x-default': '/' } },
    openGraph: {
      type: 'website',
      siteName: 'Chicken Fit',
      locale: socialLocales[locale],
      url: path,
      title,
      description,
      images: [{ url: '/menu-social.png', width: 1200, height: 630, alt: 'Chicken Fit · Samarkand' }],
    },
    twitter: { card: 'summary_large_image' },
  }
}
