/**
 * @license
 * Copyright 2026 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Act 4, the promise and the close: the launch video's orbit and globe
 * ("Open Source & Privacy-first", "Local LLMs", "Bring your own keys"),
 * its wall of agent windows, and the download card, now pointing at Roo's
 * GitHub releases.
 */

import type { FC, ReactNode } from 'react'
import { AbsoluteFill, useCurrentFrame } from 'remotion'
import { DarkWindow } from '../components/mocks'
import { Headline, type HeadlinePart, popIn } from '../components/stage'
import { blurIn, easeInOut, pop, ramp } from '../motion'
import { color, font } from '../theme'
import { FEATURE_GATES } from '../timeline'
import type { BrandId } from '../ui/brandPaths'
import { BrandMark, Icon, RooMark } from '../ui/marks'

/* ------------------------------------------------------------------ */

const MiniRoo: FC<{ width: number; style?: React.CSSProperties }> = ({
  width,
  style,
}) => (
  <div
    style={{
      width,
      height: width * 0.62,
      borderRadius: width * 0.04,
      background: '#fff',
      overflow: 'hidden',
      boxShadow:
        '0 10px 30px rgba(0,0,0,0.35), 0 0 0 1.5px rgba(233,111,55,0.6)',
      ...style,
    }}
  >
    <div style={{ height: width * 0.07, background: color.accent }} />
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: width * 0.05,
        paddingTop: width * 0.08,
      }}
    >
      <RooMark size={width * 0.16} radius={width * 0.04} />
      <div
        style={{
          width: '72%',
          height: width * 0.07,
          borderRadius: width * 0.035,
          border: '1.5px solid #e4e4e7',
        }}
      />
    </div>
  </div>
)

const OrbitBadge: FC<{ children: ReactNode; size?: number }> = ({
  children,
  size = 110,
}) => (
  <div
    style={{
      width: size,
      height: size,
      borderRadius: size / 2,
      background: `radial-gradient(circle at 35% 30%, ${color.accentBright}, ${color.accent} 70%)`,
      boxShadow: '0 0 40px rgba(233,111,55,0.5)',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
    }}
  >
    {children}
  </div>
)

const Globe: FC<{ radius: number; frame: number }> = ({ radius, frame }) => {
  const r = radius
  const phase = frame / 50
  return (
    <svg
      aria-hidden="true"
      width={r * 2}
      height={r * 2}
      viewBox={`${-r} ${-r} ${r * 2} ${r * 2}`}
    >
      <defs>
        <radialGradient id="globe-shade" cx="35%" cy="30%" r="80%">
          <stop offset="0%" stopColor="#f4f4f2" />
          <stop offset="55%" stopColor="#a9a9ad" />
          <stop offset="100%" stopColor="#3c3f47" />
        </radialGradient>
        <clipPath id="globe-clip">
          <circle r={r} />
        </clipPath>
      </defs>
      <circle r={r} fill="url(#globe-shade)" />
      <g
        clipPath="url(#globe-clip)"
        stroke="rgba(40,44,54,0.28)"
        fill="none"
        strokeWidth={2}
      >
        {Array.from({ length: 7 }, (_, k) => {
          const a = phase + (k * Math.PI) / 7
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: generated meridians
            <ellipse key={`m${k}`} rx={Math.abs(Math.cos(a)) * r} ry={r} />
          )
        })}
        {[-0.66, -0.33, 0, 0.33, 0.66].map((y) => (
          <ellipse
            key={`p${y}`}
            cy={y * r}
            rx={Math.sqrt(1 - y * y) * r}
            ry={Math.sqrt(1 - y * y) * r * 0.16}
          />
        ))}
      </g>
    </svg>
  )
}

const SECTIONS: readonly {
  from: number
  to: number
  parts: readonly HeadlinePart[]
}[] = [
  {
    from: 0,
    to: 44,
    parts: [{ text: 'Open source &' }, { text: 'private', accent: true }],
  },
  {
    from: 44,
    to: 76,
    parts: [{ text: 'Local' }, { text: 'models', accent: true }],
  },
  {
    from: 76,
    to: 112,
    parts: [{ text: 'Bring your own' }, { text: 'keys', accent: true }],
  },
  {
    from: 112,
    to: 999,
    parts: FEATURE_GATES.signedUpdates
      ? [{ text: 'Signed updates from' }, { text: 'GitHub', accent: true }]
      : [{ text: 'Updates verified from' }, { text: 'GitHub', accent: true }],
  },
]

export const ScenePrivate: FC = () => {
  const frame = useCurrentFrame()
  const globeIn = ramp(frame, 38, 62, 0, 1, easeInOut)
  const cx = 960
  const cy = 470
  const orbit = (angle: number, rx: number, ry: number) => {
    const tilt = (-14 * Math.PI) / 180
    const x0 = Math.cos(angle) * rx
    const y0 = Math.sin(angle) * ry
    return {
      x: cx + x0 * Math.cos(tilt) - y0 * Math.sin(tilt),
      y: cy + x0 * Math.sin(tilt) + y0 * Math.cos(tilt),
      front: Math.sin(angle) > 0,
    }
  }
  const rx = 330 + globeIn * 300
  const ry = 330 - globeIn * 170
  const base = frame / 22
  // what orbits: lock + GitHub, then Ollama, then OpenAI / Claude / Gemini, then GitHub
  const badges: { key: string; node: ReactNode; on: number; offset: number }[] =
    [
      {
        key: 'lock',
        node: <Icon name="lock" size={52} color="#fff" />,
        on: 1 - ramp(frame, 40, 48),
        offset: 0,
      },
      {
        key: 'gh',
        node: <Icon name="github" size={52} color="#fff" />,
        on: 1 - ramp(frame, 40, 48),
        offset: Math.PI,
      },
      {
        key: 'ollama',
        node: <BrandMark id="ollama" size={58} fill="#fff" />,
        on: ramp(frame, 46, 54) * (1 - ramp(frame, 108, 116)),
        offset: 0.4,
      },
      ...(['openai', 'claude', 'gemini'] as BrandId[]).map((id, i) => ({
        key: id,
        node: <BrandMark id={id} size={54} fill="#fff" />,
        on: ramp(frame, 80 + i * 4, 88 + i * 4) * (1 - ramp(frame, 108, 116)),
        offset: 0.4 + ((i + 1) * Math.PI * 2) / 4,
      })),
      {
        key: 'gh2',
        node: <Icon name="github" size={52} color="#fff" />,
        on: ramp(frame, 114, 122),
        offset: 1.2,
      },
    ]
  const placed = badges.map((b) => ({
    ...b,
    ...orbit(base + b.offset, rx, ry),
  }))
  const badgeEl = (b: (typeof placed)[number]) => (
    <div
      key={b.key}
      style={{
        position: 'absolute',
        left: b.x,
        top: b.y,
        translate: '-50% -50%',
        opacity: b.on,
        scale: String((b.front ? 1 : 0.8) * (0.6 + 0.4 * b.on)),
      }}
    >
      <OrbitBadge>{b.node}</OrbitBadge>
    </div>
  )
  return (
    <AbsoluteFill>
      {/* orbit path */}
      <svg
        aria-hidden="true"
        width={1920}
        height={1080}
        style={{ position: 'absolute', inset: 0 }}
      >
        <ellipse
          cx={cx}
          cy={cy}
          rx={rx}
          ry={ry}
          transform={`rotate(-14 ${cx} ${cy})`}
          fill="none"
          stroke="rgba(233,111,55,0.55)"
          strokeWidth={3}
          style={{ filter: 'drop-shadow(0 0 8px rgba(233,111,55,0.6))' }}
        />
      </svg>
      {placed.filter((b) => !b.front).map(badgeEl)}
      {/* globe */}
      <div
        style={{
          position: 'absolute',
          left: cx - 300,
          top: cy - 300,
          opacity: globeIn,
          scale: String(0.6 + 0.4 * globeIn),
        }}
      >
        <Globe radius={300} frame={frame} />
        {[
          [-140, -170],
          [60, -200],
          [150, -60],
          [-60, -40],
          [-170, 70],
          [80, 120],
        ].map(([x, y], i) => (
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: static spots
            key={i}
            style={{
              position: 'absolute',
              left: 300 + x - 55,
              top: 300 + y - 34,
              ...popIn(frame, 50 + i * 4, 0.4),
            }}
          >
            <MiniRoo width={110} />
          </div>
        ))}
      </div>
      {/* the single window of the first beat */}
      <div
        style={{
          position: 'absolute',
          left: cx - 210,
          top: cy - 130,
          ...popIn(frame, 0, 0.8),
          opacity: (1 - globeIn) * ramp(frame, 0, 8),
          scale: String(1 - globeIn * 0.6),
        }}
      >
        <MiniRoo width={420} />
      </div>
      {placed.filter((b) => b.front).map(badgeEl)}
      {SECTIONS.map((section) => {
        if (frame < section.from - 2 || frame > section.to + 10) return null
        const out = ramp(frame, section.to, section.to + 8)
        return (
          <div
            key={section.from}
            style={{
              position: 'absolute',
              left: 0,
              right: 0,
              top: 900,
              opacity: 1 - out,
              filter: out > 0 ? `blur(${out * 10}px)` : undefined,
            }}
          >
            <Headline parts={section.parts} start={section.from} size={84} />
          </div>
        )
      })}
    </AbsoluteFill>
  )
}

/* ------------------------------------------------------------------ */

const AGENT_WINDOWS = [
  { x: 150, y: 120, v: 'list' },
  { x: 1180, y: 90, v: 'chart' },
  { x: 680, y: 300, v: 'board' },
  { x: 110, y: 600, v: 'doc' },
  { x: 1220, y: 560, v: 'list' },
  { x: 700, y: 700, v: 'board' },
] as const

export const SceneAgents: FC = () => {
  const frame = useCurrentFrame()
  const spread = ramp(frame, 0, 30, 0, 1, easeInOut)
  const zoom = 1.08 - ramp(frame, 0, 106) * 0.1
  return (
    <AbsoluteFill style={{ scale: String(zoom) }}>
      {AGENT_WINDOWS.map((win, i) => {
        const x = 700 + (win.x - 700) * spread
        const y = 340 + (win.y - 340) * spread
        const lit = ramp(frame, 20 + i * 8, 30 + i * 8)
        const badge = pop(frame, 22 + i * 8)
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: static layout
          <div key={i} style={{ position: 'absolute', left: x, top: y }}>
            <DarkWindow
              width={560}
              height={360}
              variant={win.v}
              outline={lit}
            />
            <div
              style={{
                position: 'absolute',
                left: 380,
                top: 170,
                scale: String(badge),
                opacity: badge > 0.02 ? 1 : 0,
              }}
            >
              <svg
                aria-hidden="true"
                width={30}
                height={30}
                style={{ position: 'absolute', left: -26, top: -22 }}
              >
                <path d="M2 2 L28 12 L14 16 L10 28 Z" fill={color.accent} />
              </svg>
              <div
                style={{
                  width: 96,
                  height: 96,
                  borderRadius: 48,
                  background: color.accent,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  boxShadow: '0 0 40px rgba(233,111,55,0.55)',
                }}
              >
                <RooMark size={64} radius={32} />
              </div>
            </div>
          </div>
        )
      })}
    </AbsoluteFill>
  )
}

/* ------------------------------------------------------------------ */

export const SceneOutro: FC = () => {
  const frame = useCurrentFrame()
  const fade = ramp(frame, 168, 192)
  return (
    <AbsoluteFill style={{ alignItems: 'center' }}>
      <div
        style={{
          position: 'absolute',
          top: 150,
          display: 'flex',
          alignItems: 'center',
          gap: 40,
          ...popIn(frame, 0, 0.6),
        }}
      >
        <RooMark
          size={200}
          radius={50}
          shadow="0 0 80px rgba(233,111,55,0.45), 0 30px 60px rgba(0,0,0,0.4)"
        />
        <span
          style={{
            fontFamily: font.sans,
            fontWeight: 700,
            fontSize: 170,
            letterSpacing: '-0.04em',
            color: color.onDark,
          }}
        >
          Roo
        </span>
      </div>
      <div style={{ position: 'absolute', top: 500, left: 0, right: 0 }}>
        <Headline
          parts={[
            { text: 'Download for' },
            { text: 'macOS & Windows', accent: true },
          ]}
          start={14}
          size={104}
        />
      </div>
      <div
        style={{
          position: 'absolute',
          top: 700,
          display: 'flex',
          alignItems: 'center',
          gap: 20,
          padding: '20px 40px',
          borderRadius: 999,
          background: 'rgba(255,255,255,0.06)',
          border: '1.5px solid rgba(255,255,255,0.18)',
          fontFamily: font.mono,
          fontSize: 44,
          color: color.onDark,
          ...blurIn(frame, 30, 14, 12),
        }}
      >
        <Icon name="github" size={44} color={color.onDark} />
        github.com/itsramananshul/Roo
      </div>
      <div
        style={{
          position: 'absolute',
          top: 840,
          fontFamily: font.sans,
          fontSize: 30,
          color: color.onDarkMuted,
          ...blurIn(frame, 44, 14, 8),
        }}
      >
        Free and open source · AGPL-3.0
      </div>
      <AbsoluteFill style={{ background: '#0d1117', opacity: fade }} />
    </AbsoluteFill>
  )
}
