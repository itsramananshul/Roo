/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Small drawing primitives shared by every RooLaunch scene: lucide icons,
 * agent/model brand marks, third-party app icons and the Roo panda.
 */

import type { CSSProperties, FC } from 'react'
import { Img, staticFile } from 'remotion'
import { BRAND_PATHS, type BrandId } from './brandPaths'
import { ICON_NODES, type IconName } from './iconNodes'

export const Icon: FC<{
  name: IconName
  size?: number
  color?: string
  strokeWidth?: number
  style?: CSSProperties
  spin?: number
}> = ({
  name,
  size = 24,
  color = 'currentColor',
  strokeWidth = 2,
  style,
  spin,
}) => (
  <svg
    aria-hidden="true"
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke={color}
    strokeWidth={strokeWidth}
    strokeLinecap="round"
    strokeLinejoin="round"
    style={{
      flexShrink: 0,
      ...(spin === undefined ? null : { rotate: `${spin}deg` }),
      ...style,
    }}
  >
    {ICON_NODES[name].map(([tag, attrs], index) => {
      const Tag = tag as 'path'
      // biome-ignore lint/suspicious/noArrayIndexKey: static icon geometry
      return <Tag key={index} {...(attrs as Record<string, string>)} />
    })}
  </svg>
)

export const BrandMark: FC<{ id: BrandId; size?: number; fill?: string }> = ({
  id,
  size = 24,
  fill,
}) => {
  const mark = BRAND_PATHS[id]
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox={mark.viewBox}
      style={{ flexShrink: 0 }}
    >
      <path
        d={mark.d}
        fill={fill ?? mark.fill}
        fillRule={id === 'claude' ? 'nonzero' : 'evenodd'}
      />
    </svg>
  )
}

export type AppIconId =
  | 'gmail'
  | 'slack'
  | 'stripe'
  | 'linkedin'
  | 'google_calendar'
  | 'notion'
  | 'jira'
  | 'outlook'
  | 'github'
  | 'google_drive'
  | 'microsoft_teams'
  | 'figma'

/** Third-party app icons, the same files apps/app ships in assets/mcp-icons. */
export const AppIcon: FC<{ id: AppIconId; size?: number; radius?: number }> = ({
  id,
  size = 40,
  radius,
}) => (
  <div
    style={{
      width: size,
      height: size,
      borderRadius: radius ?? size * 0.24,
      overflow: 'hidden',
      flexShrink: 0,
      background: '#fff',
    }}
  >
    <Img
      src={staticFile(`roo-launch/icons/${id}.svg`)}
      style={{ width: '100%', height: '100%', display: 'block' }}
    />
  </div>
)

/**
 * The one place the video's Roo logo comes from. Every Roo mark in the video
 * (reveal, toolbar button, agent pill, the badges on the window wall, the
 * download card) is a RooMark, so replacing this file swaps the logo
 * everywhere. Use a square image at least 512 px (1024 px for 4K headroom);
 * a transparent PNG still sits on the white tile. For an SVG, drop it next to
 * this one and change the extension here.
 */
export const ROO_LOGO_ASSET = 'roo-launch/roo-logo.png'

/** Roo's logo (currently the panda from apps/app/assets/roo_logo.png) on its white tile. */
export const RooMark: FC<{
  size?: number
  radius?: number
  shadow?: string
  tile?: boolean
}> = ({ size = 64, radius, shadow, tile = true }) => (
  <div
    style={{
      width: size,
      height: size,
      borderRadius: tile ? (radius ?? size * 0.26) : 0,
      background: tile ? '#ffffff' : 'transparent',
      boxShadow: shadow,
      overflow: 'hidden',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    }}
  >
    <Img
      src={staticFile(ROO_LOGO_ASSET)}
      style={{
        width: tile ? '86%' : '100%',
        height: tile ? '86%' : '100%',
        objectFit: 'contain',
      }}
    />
  </div>
)
