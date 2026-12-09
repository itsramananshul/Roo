/**
 * @license
 * Copyright 2026 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Look of the RooLaunch video. The dark/light stage colours and the serif
 * headline treatment follow the BrowserOS launch video this one remakes;
 * the accent and the UI tokens are Roo's own (apps/app/styles/global.css,
 * converted from oklch), so the mock screens read like the real product.
 */

import { loadFont as loadSerif } from '@remotion/google-fonts/EBGaramond'
import { loadFont as loadSans } from '@remotion/google-fonts/Geist'
import { loadFont as loadMono } from '@remotion/google-fonts/GeistMono'

const { fontFamily: serifFamily } = loadSerif('normal', {
  weights: ['400', '500'],
  subsets: ['latin'],
})
loadSerif('italic', { weights: ['400', '500'], subsets: ['latin'] })

const { fontFamily: sansFamily } = loadSans('normal', {
  weights: ['400', '500', '600', '700'],
  subsets: ['latin'],
})

const { fontFamily: monoFamily } = loadMono('normal', {
  weights: ['400', '500'],
  subsets: ['latin'],
})

export const font = {
  serif: `"${serifFamily}", Georgia, serif`,
  sans: `"${sansFamily}", system-ui, sans-serif`,
  mono: `"${monoFamily}", ui-monospace, monospace`,
} as const

export const color = {
  // Roo's --accent-orange / --accent-orange-bright.
  accent: '#e96f37',
  accentBright: '#ff7c35',
  accentSoft: 'rgba(233, 111, 55, 0.12)',
  accentLine: 'rgba(233, 111, 55, 0.35)',
  // The bamboo leaf in Roo's panda mark.
  bamboo: '#6aa431',

  // Dark stage (launch-video slate with a warm glow from below).
  stageTop: '#283543',
  stageBottom: '#2b2e37',
  stageGlow: 'rgba(214, 92, 38, 0.42)',
  glass: 'rgba(36, 46, 60, 0.82)',
  glassBorder: 'rgba(255, 255, 255, 0.22)',
  onDark: '#f4f1ec',
  onDarkMuted: 'rgba(244, 241, 236, 0.62)',

  // Act 1 night stage and its cards.
  night: '#141312',
  nightCard: '#1f1d1b',
  nightLine: 'rgba(255, 245, 235, 0.10)',

  // Light stage + app UI (Roo light theme tokens).
  paper: '#fffdfb',
  peach: '#fbe1d3',
  ink: '#18181b',
  ink2: '#3f3f46',
  muted: '#f5f4f2',
  mutedFg: '#71717a',
  border: '#e4e4e7',
  card: '#fdfdfc',
  emerald: '#059669',
  red: '#dc2626',
} as const

export const WIDTH = 1920
export const HEIGHT = 1080
