/**
 * @license
 * Copyright 2026 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * The stage: backdrops, the per-scene blur dissolve, serif headlines, the
 * cursor and the pop-in that the launch video is built from.
 */

import type { CSSProperties, FC, ReactNode } from 'react'
import { AbsoluteFill, useCurrentFrame } from 'remotion'
import { blurIn, pop, ramp } from '../motion'
import { color, font } from '../theme'
import { type Backdrop, OVERLAP, PLACED_SCENES } from '../timeline'

/* ------------------------------------------------------------------ */
/* Backdrops                                                           */
/* ------------------------------------------------------------------ */

function backdropWeights(frame: number): Record<Backdrop, number> {
  const weights: Record<Backdrop, number> = {
    night: 0,
    dark: 0,
    light: 0,
    grid: 0,
  }
  const index = Math.max(
    0,
    PLACED_SCENES.findIndex(
      (scene) => frame >= scene.from && frame < scene.from + scene.duration,
    ),
  )
  const current = PLACED_SCENES[index] ?? PLACED_SCENES[0]
  const previous = PLACED_SCENES[index - 1]
  const at = current.backdropAt ?? 0
  const t = previous ? ramp(frame - current.from, at, at + OVERLAP + 6) : 1
  weights[current.backdrop] += t
  if (previous) weights[previous.backdrop] += 1 - t
  return weights
}

const DarkStage: FC<{ grid?: boolean }> = ({ grid }) => {
  const frame = useCurrentFrame()
  const breathe = 0.85 + Math.sin(frame / 45) * 0.15
  return (
    <AbsoluteFill
      style={{
        background: `linear-gradient(180deg, ${color.stageTop} 0%, ${color.stageBottom} 100%)`,
      }}
    >
      <AbsoluteFill
        style={{
          opacity: breathe,
          background: `radial-gradient(ellipse 70% 55% at 50% 108%, ${color.stageGlow} 0%, rgba(120,52,28,0.18) 45%, transparent 75%)`,
        }}
      />
      {grid ? (
        <AbsoluteFill
          style={{
            backgroundImage:
              'linear-gradient(rgba(255,255,255,0.035) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,0.035) 1px, transparent 1px)',
            backgroundSize: '96px 96px',
            backgroundPosition: '-1px -1px',
          }}
        />
      ) : null}
      <AbsoluteFill
        style={{
          background:
            'radial-gradient(ellipse 90% 80% at 50% 40%, transparent 55%, rgba(10,14,20,0.35) 100%)',
        }}
      />
    </AbsoluteFill>
  )
}

/**
 * Act 1's stage: warm charcoal with a fine dot field and a slow sweep of
 * light, quieter than the slate stage so the clutter on it reads as noise.
 */
const NightStage: FC = () => {
  const frame = useCurrentFrame()
  const sweep = -30 + ((frame * 0.35) % 160)
  return (
    <AbsoluteFill style={{ background: color.night }}>
      <AbsoluteFill
        style={{
          backgroundImage:
            'radial-gradient(rgba(255,255,255,0.07) 1.2px, transparent 1.5px)',
          backgroundSize: '24px 24px',
          maskImage:
            'radial-gradient(ellipse 75% 70% at 50% 45%, black 20%, transparent 85%)',
        }}
      />
      <AbsoluteFill
        style={{
          background: `linear-gradient(105deg, transparent ${sweep}%, rgba(255,240,225,0.045) ${sweep + 12}%, transparent ${sweep + 28}%)`,
        }}
      />
      <AbsoluteFill
        style={{
          background:
            'radial-gradient(ellipse 80% 70% at 50% 50%, transparent 50%, rgba(0,0,0,0.45) 100%)',
        }}
      />
    </AbsoluteFill>
  )
}

const LightStage: FC = () => (
  <AbsoluteFill style={{ background: color.paper }}>
    <AbsoluteFill
      style={{
        backgroundImage:
          'radial-gradient(rgba(233,111,55,0.10) 1.6px, transparent 1.8px)',
        backgroundSize: '30px 30px',
        maskImage:
          'linear-gradient(180deg, rgba(0,0,0,0.9) 0%, rgba(0,0,0,0.25) 45%, transparent 70%)',
      }}
    />
    <AbsoluteFill
      style={{
        background: `radial-gradient(ellipse 85% 60% at 50% 112%, ${color.peach} 0%, rgba(251,225,211,0.55) 40%, transparent 72%)`,
      }}
    />
  </AbsoluteFill>
)

export const Backdrops: FC = () => {
  const frame = useCurrentFrame()
  const w = backdropWeights(frame)
  return (
    <AbsoluteFill>
      {w.night > 0 ? (
        <AbsoluteFill style={{ opacity: w.night }}>
          <NightStage />
        </AbsoluteFill>
      ) : null}
      {w.dark > 0 ? (
        <AbsoluteFill style={{ opacity: w.dark }}>
          <DarkStage />
        </AbsoluteFill>
      ) : null}
      {w.grid > 0 ? (
        <AbsoluteFill style={{ opacity: w.grid }}>
          <DarkStage grid />
        </AbsoluteFill>
      ) : null}
      {w.light > 0 ? (
        <AbsoluteFill style={{ opacity: w.light }}>
          <LightStage />
        </AbsoluteFill>
      ) : null}
    </AbsoluteFill>
  )
}

/* ------------------------------------------------------------------ */
/* Scene shell: blur dissolve in and out                               */
/* ------------------------------------------------------------------ */

export const SceneShell: FC<{
  span: number
  isFirst?: boolean
  isLast?: boolean
  children: ReactNode
}> = ({ span, isFirst, isLast, children }) => {
  const frame = useCurrentFrame()
  const enter = isFirst ? 1 : ramp(frame, 0, OVERLAP)
  const exit = isLast ? 0 : ramp(frame, span - OVERLAP, span)
  const opacity = enter * (1 - exit)
  const blur = (1 - enter) * 14 + exit * 18
  const scale = 1 + (1 - enter) * 0.04 - exit * 0.04
  return (
    <AbsoluteFill
      style={{
        opacity,
        filter: blur > 0.05 ? `blur(${blur}px)` : undefined,
        scale: String(scale),
      }}
    >
      {children}
    </AbsoluteFill>
  )
}

/* ------------------------------------------------------------------ */
/* Headlines                                                           */
/* ------------------------------------------------------------------ */

export interface HeadlinePart {
  text: string
  accent?: boolean
}

/**
 * Serif headline with the launch video's word-by-word blur reveal. Accent
 * parts are set in orange italic ("in the browser", "chaos").
 */
export const Headline: FC<{
  parts: readonly HeadlinePart[]
  start: number
  size?: number
  tone?: 'dark' | 'light'
  stagger?: number
  align?: CSSProperties['textAlign']
  style?: CSSProperties
}> = ({
  parts,
  start,
  size = 96,
  tone = 'dark',
  stagger = 3,
  align = 'center',
  style,
}) => {
  const frame = useCurrentFrame()
  let wordIndex = 0
  return (
    <div
      style={{
        fontFamily: font.serif,
        fontSize: size,
        lineHeight: 1.12,
        letterSpacing: '-0.01em',
        color: tone === 'dark' ? color.onDark : color.ink,
        textAlign: align,
        ...style,
      }}
    >
      {parts.map((part, partIndex) => (
        <span
          // biome-ignore lint/suspicious/noArrayIndexKey: static copy
          key={partIndex}
          style={
            part.accent
              ? { color: color.accent, fontStyle: 'italic' }
              : undefined
          }
        >
          {part.text.split(' ').map((word, i, words) => {
            const at = start + wordIndex * stagger
            wordIndex += 1
            return (
              <span
                // biome-ignore lint/suspicious/noArrayIndexKey: static copy
                key={i}
                style={{ display: 'inline-block', ...blurIn(frame, at, 14) }}
              >
                {word}
                {i < words.length - 1 || partIndex < parts.length - 1
                  ? ' '
                  : ''}
              </span>
            )
          })}
        </span>
      ))}
    </div>
  )
}

/** Feature-scene caption: serif headline plus a quiet sans line under it. */
export const Caption: FC<{
  parts: readonly HeadlinePart[]
  sub?: string
  start?: number
  top?: number
  tone?: 'dark' | 'light'
}> = ({ parts, sub, start = 4, top = 64, tone = 'light' }) => {
  const frame = useCurrentFrame()
  return (
    <div
      style={{
        position: 'absolute',
        top,
        left: 0,
        right: 0,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: 14,
      }}
    >
      <Headline parts={parts} start={start} size={84} tone={tone} />
      {sub ? (
        <div
          style={{
            fontFamily: font.sans,
            fontSize: 30,
            fontWeight: 500,
            color: tone === 'light' ? color.mutedFg : color.onDarkMuted,
            letterSpacing: '0.01em',
            ...blurIn(frame, start + 12, 14, 10),
          }}
        >
          {sub}
        </div>
      ) : null}
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Cursor                                                              */
/* ------------------------------------------------------------------ */

export const Cursor: FC<{
  x: number
  y: number
  clicks?: readonly number[]
  size?: number
  label?: string
  opacity?: number
  tone?: 'white' | 'agent'
}> = ({ x, y, clicks = [], size = 46, label, opacity = 1, tone = 'white' }) => {
  const frame = useCurrentFrame()
  let press = 0
  let ripple = -1
  for (const at of clicks) {
    const d = frame - at
    if (d >= -3 && d < 6) press = Math.max(press, 1 - Math.abs(d - 1) / 5)
    if (d >= 0 && d < 16) ripple = d / 16
  }
  const fill = tone === 'agent' ? color.accent : '#ffffff'
  const stroke = tone === 'agent' ? '#ffffff' : '#11151c'
  return (
    <div
      style={{
        position: 'absolute',
        left: x,
        top: y,
        opacity,
        pointerEvents: 'none',
        zIndex: 50,
      }}
    >
      {ripple >= 0 ? (
        <div
          style={{
            position: 'absolute',
            left: -30 * (0.4 + ripple),
            top: -30 * (0.4 + ripple),
            width: 60 * (0.4 + ripple),
            height: 60 * (0.4 + ripple),
            borderRadius: '50%',
            border: `3px solid ${color.accent}`,
            opacity: 1 - ripple,
          }}
        />
      ) : null}
      <svg
        aria-hidden="true"
        width={size}
        height={size}
        viewBox="0 0 24 24"
        style={{
          scale: String(1 - press * 0.16),
          transformOrigin: '0 0',
          filter: 'drop-shadow(0 4px 8px rgba(0,0,0,0.35))',
        }}
      >
        <path
          d="M4.2 2.6 L19.6 12.1 L12.6 13.4 L9.3 20.2 Z"
          fill={fill}
          stroke={stroke}
          strokeWidth={1.5}
          strokeLinejoin="round"
        />
      </svg>
      {label ? (
        <div
          style={{
            position: 'absolute',
            left: size * 0.55,
            top: size * 0.8,
            padding: '6px 20px 8px',
            borderRadius: 999,
            background: `linear-gradient(180deg, ${color.accentBright}, ${color.accent})`,
            color: '#2a160c',
            fontFamily: font.serif,
            fontStyle: 'italic',
            fontSize: 34,
            lineHeight: 1,
            boxShadow: '0 8px 20px rgba(233,111,55,0.35)',
            whiteSpace: 'nowrap',
          }}
        >
          {label}
        </div>
      ) : null}
    </div>
  )
}

/** Popping entrance used for cards and chips. */
export function popIn(frame: number, start: number, from = 0.6): CSSProperties {
  const p = pop(frame, start)
  const t = ramp(frame, start, start + 8)
  return {
    opacity: t,
    scale: String(from + (1 - from) * p),
    filter: t < 1 ? `blur(${(1 - t) * 8}px)` : undefined,
  }
}
