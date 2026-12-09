/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * The night stage's building blocks, shared by the opening (Act 1) and the
 * close (Act 4) so both read as the same video: warm dark glass tiles and
 * bold sans headlines whose words rise out of a mask.
 */

import type { CSSProperties, FC, ReactNode } from 'react'
import { useCurrentFrame } from 'remotion'
import { ramp } from '../motion'
import { color, font } from '../theme'

/* ------------------------------------------------------------------ */
/* Night-stage type and tiles (Act 1 and Act 4)                       */
/* ------------------------------------------------------------------ */

/** Warm dark glass tile for the charcoal stage. */
export const Tile: FC<{
  children?: ReactNode
  style?: CSSProperties
  glow?: boolean
}> = ({ children, style, glow }) => (
  <div
    style={{
      background: 'rgba(42, 38, 34, 0.88)',
      border: '1.5px solid rgba(255, 240, 225, 0.16)',
      borderRadius: 28,
      boxShadow: glow
        ? '0 30px 80px rgba(0,0,0,0.5), 0 0 70px rgba(255,124,53,0.20)'
        : '0 24px 60px rgba(0,0,0,0.42)',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      ...style,
    }}
  >
    {children}
  </div>
)

/** Bold sans words that rise out of a mask, one after another. */
export const MaskLine: FC<{
  text: string
  start: number
  size: number
  accent?: boolean
  stagger?: number
  style?: CSSProperties
}> = ({ text, start, size, accent, stagger = 3, style }) => {
  const frame = useCurrentFrame()
  const words = text.split(' ')
  return (
    <div
      style={{
        fontFamily: font.sans,
        fontWeight: 700,
        fontSize: size,
        lineHeight: 1.05,
        letterSpacing: '-0.035em',
        color: accent ? color.accentBright : color.onDark,
        whiteSpace: 'nowrap',
        ...style,
      }}
    >
      {words.map((word, i) => {
        const t = ramp(frame, start + i * stagger, start + i * stagger + 12)
        return (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: static copy
            key={i}
            style={{
              display: 'inline-block',
              overflow: 'hidden',
              verticalAlign: 'top',
              paddingBottom: size * 0.1,
              marginBottom: -size * 0.1,
            }}
          >
            <span
              style={{
                display: 'inline-block',
                translate: `0 ${(1 - t) * 110}%`,
              }}
            >
              {word}
              {i < words.length - 1 ? ' ' : ''}
            </span>
          </span>
        )
      })}
    </div>
  )
}
