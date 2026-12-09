'use client'

import { useState, type ComponentProps, type ReactNode } from 'react'
import { thumbOf } from './photo'

type ImageProps = Omit<ComponentProps<'img'>, 'src' | 'srcSet' | 'onError'> & { alt: string }
type MenuPhotoProps = ImageProps & { src?: string | null; fallback?: ReactNode }

export function MenuPhoto({ src, fallback = null, ...props }: MenuPhotoProps) {
  const thumbnail = thumbOf(src)
  if (!src || !thumbnail) return fallback
  return <PhotoAttempts key={src} original={src} thumbnail={thumbnail} fallback={fallback} props={props} />
}

function PhotoAttempts({ original, thumbnail, fallback, props }: {
  original: string; thumbnail: string; fallback: ReactNode; props: ImageProps
}) {
  const [attempt, setAttempt] = useState<'thumbnail' | 'original' | 'failed'>('thumbnail')
  if (attempt === 'failed') return fallback
  const src = attempt === 'thumbnail' ? thumbnail : original
  return <img {...props} alt={props.alt} src={src} onError={() => setAttempt(src === original ? 'failed' : 'original')} />
}
