/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Act 1, the problem. Same shots and beats as the launch video's opening (a
 * question, the apps a day is split across, the day living in the browser,
 * the tab pile-up, the copy-and-paste busywork, the hours it costs),
 * restyled for Roo: a warm charcoal stage instead of the slate one, Geist
 * headlines that rise out of a mask instead of serif blur-ins, mirrored and
 * re-placed layouts, light context menus, and Roo's own wording.
 */

import type { FC } from 'react'
import { AbsoluteFill, useCurrentFrame } from 'remotion'
import { DarkWindow } from '../components/mocks'
import { MaskLine, Tile } from '../components/night'
import { Cursor, popIn } from '../components/stage'
import { along, easeInOut, pop, ramp, seeded } from '../motion'
import { color, font } from '../theme'
import { sceneById } from '../timeline'
import { AppIcon, type AppIconId, Icon } from '../ui/marks'

const cues = (id: Parameters<typeof sceneById>[0]) =>
  sceneById(id)?.cues?.click ?? []

/* ------------------------------------------------------------------ */
/* 1. The question                                                     */
/* ------------------------------------------------------------------ */

export const SceneQuestion: FC = () => {
  const frame = useCurrentFrame()
  const clicks = cues('question')
  const press = clicks.some((c) => frame >= c && frame < c + 5) ? 0.93 : 1
  const burst = ramp(frame, 84, 100)
  const breathe = 1 + Math.sin(frame / 9) * 0.015
  const cursor = along(frame, [
    { f: 18, x: 330, y: 960 },
    { f: 70, x: 984, y: 518 },
  ])
  return (
    <AbsoluteFill>
      <div
        style={{
          position: 'absolute',
          left: 960 - 90,
          top: 470 - 90,
          ...popIn(frame, 8, 0.5),
        }}
      >
        <Tile
          glow
          style={{
            width: 180,
            height: 180,
            borderRadius: 46,
            scale: String(press * breathe * (1 + burst * 0.5)),
            opacity: 1 - burst,
          }}
        >
          <span
            style={{
              fontFamily: font.mono,
              fontWeight: 500,
              fontSize: 100,
              color: color.accentBright,
            }}
          >
            ?
          </span>
        </Tile>
      </div>
      <Cursor
        x={cursor.x}
        y={cursor.y}
        clicks={clicks}
        opacity={ramp(frame, 18, 26) * (1 - burst)}
      />
    </AbsoluteFill>
  )
}

/* ------------------------------------------------------------------ */
/* 2. The apps a day is split across                                   */
/* ------------------------------------------------------------------ */

const APP_CHIPS: readonly {
  id: AppIconId
  label: string
  x: number
  y: number
}[] = [
  { id: 'slack', label: 'Slack', x: 960, y: 540 },
  { id: 'gmail', label: 'Gmail', x: 1450, y: 770 },
  { id: 'jira', label: 'Jira', x: 1360, y: 300 },
  { id: 'outlook', label: 'Outlook', x: 460, y: 260 },
  { id: 'microsoft_teams', label: 'Teams', x: 470, y: 780 },
  { id: 'notion', label: 'Notion', x: 1660, y: 530 },
  { id: 'google_calendar', label: 'Calendar', x: 250, y: 520 },
  { id: 'github', label: 'GitHub', x: 920, y: 890 },
  { id: 'linkedin', label: 'LinkedIn', x: 960, y: 180 },
]

export const SceneApps: FC = () => {
  const frame = useCurrentFrame()
  const frameIn = ramp(frame, 62, 84)
  const gather = ramp(frame, 74, 100, 0, 1, easeInOut)
  return (
    <AbsoluteFill style={{ scale: String(1 - gather * 0.42) }}>
      {/* soft warm motes drifting down behind the chips */}
      {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => {
        const x = 160 + seeded(i + 5) * 1600
        const y = 100 + seeded(i + 17) * 780
        const r = 60 + seeded(i + 29) * 70
        return (
          <div
            key={i}
            style={{
              position: 'absolute',
              left: x + Math.cos((frame + i * 20) / 34) * 24,
              top: y + frame * 0.35,
              width: r,
              height: r,
              borderRadius: '50%',
              background: 'rgba(255, 196, 160, 0.14)',
              filter: 'blur(14px)',
              opacity: ramp(frame, i * 3, i * 3 + 16),
            }}
          />
        )
      })}
      {APP_CHIPS.map((chip, i) => {
        const p = pop(frame, 2 + i * 3, 140)
        const x = 960 + (chip.x - 960) * p + Math.cos((frame + i * 13) / 26) * 8
        const y = 540 + (chip.y - 540) * p + Math.sin((frame + i * 7) / 30) * 8
        return (
          <div
            key={chip.id}
            style={{
              position: 'absolute',
              left: x,
              top: y,
              translate: '-50% -50%',
              opacity: ramp(frame, 2 + i * 3, 10 + i * 3),
            }}
          >
            <Tile
              style={{
                padding: '18px 36px 18px 20px',
                gap: 18,
                borderRadius: 999,
              }}
            >
              <AppIcon id={chip.id} size={52} radius={26} />
              <span
                style={{
                  fontFamily: font.sans,
                  fontSize: 40,
                  fontWeight: 600,
                  letterSpacing: '-0.01em',
                  color: color.onDark,
                }}
              >
                {chip.label}
              </span>
            </Tile>
          </div>
        )
      })}
      {/* a Roo window closing around them */}
      <div
        style={{
          position: 'absolute',
          left: 100,
          top: 80,
          width: 1720,
          height: 920,
          borderRadius: 34,
          overflow: 'hidden',
          border: '2px solid rgba(255,240,225,0.22)',
          boxShadow: '0 40px 120px rgba(0,0,0,0.45)',
          opacity: frameIn,
          scale: String(1.25 - frameIn * 0.25),
        }}
      >
        <div
          style={{
            height: 60,
            background: color.accent,
            display: 'flex',
            alignItems: 'center',
            gap: 14,
            padding: '0 26px',
          }}
        >
          {[0, 1, 2].map((d) => (
            <div
              key={d}
              style={{
                width: 16,
                height: 16,
                borderRadius: 8,
                background: 'rgba(255,255,255,0.75)',
              }}
            />
          ))}
        </div>
      </div>
    </AbsoluteFill>
  )
}

/* ------------------------------------------------------------------ */
/* 3. It all lives in the browser                                     */
/* ------------------------------------------------------------------ */

const GLOBE = { size: 300, gap: 76, text: 780 }
const GLOBE_X =
  (1920 - (GLOBE.size + GLOBE.gap + GLOBE.text)) / 2 + GLOBE.size / 2

export const SceneDayRuns: FC = () => {
  const frame = useCurrentFrame()
  const zoom = ramp(frame, 60, 90, 0, 1, easeInOut)
  const cursor = along(frame, [
    { f: 10, x: 260, y: 900 },
    { f: 40, x: GLOBE_X + 40, y: 580 },
  ])
  return (
    <AbsoluteFill
      style={{
        alignItems: 'center',
        justifyContent: 'center',
        scale: String(1 + zoom * 1.6),
        transformOrigin: `${GLOBE_X}px 540px`,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: GLOBE.gap }}>
        <div style={popIn(frame, 4, 0.5)}>
          <Tile
            glow
            style={{
              width: GLOBE.size,
              height: GLOBE.size,
              borderRadius: 150,
              borderColor: 'rgba(255,124,53,0.45)',
            }}
          >
            <Icon
              name="globe"
              size={190}
              strokeWidth={1.5}
              color="rgba(255,170,120,0.85)"
            />
          </Tile>
        </div>
        <div style={{ width: GLOBE.text }}>
          <MaskLine text="Your whole day" start={10} size={104} />
          <MaskLine
            text="lives in a browser."
            start={22}
            size={104}
            accent
            style={{ marginTop: 6 }}
          />
        </div>
      </div>
      <Cursor
        x={cursor.x}
        y={cursor.y}
        opacity={ramp(frame, 10, 18) * (1 - zoom)}
      />
    </AbsoluteFill>
  )
}

/* ------------------------------------------------------------------ */
/* 4. The tab pile-up                                                  */
/* ------------------------------------------------------------------ */

const TAB_ICONS: readonly AppIconId[] = [
  'jira',
  'gmail',
  'slack',
  'github',
  'linkedin',
  'stripe',
  'notion',
  'google_drive',
  'outlook',
  'figma',
  'google_calendar',
  'microsoft_teams',
]

export const SceneTabs: FC = () => {
  const frame = useCurrentFrame()
  const grow = ramp(frame, 0, 40, 0.3, 1, easeInOut)
  const push = ramp(frame, 42, 72, 0, 1, easeInOut)
  const tabCount = Math.round(ramp(frame, 36, 84, 3, 30))
  const count = Math.round(ramp(frame, 66, 94, 3, 72))
  const favicons = Array.from({ length: tabCount }, (_, i) => (
    <AppIcon
      // biome-ignore lint/suspicious/noArrayIndexKey: generated tabs
      key={i}
      id={TAB_ICONS[i % TAB_ICONS.length]}
      size={26}
      radius={6}
    />
  ))
  return (
    <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center' }}>
      {/* receding outlines: the tunnel into the window */}
      {[0, 1, 2].map((ring) => {
        const s = grow * (1.2 + ring * 0.2)
        return (
          <div
            key={ring}
            style={{
              position: 'absolute',
              width: 1240,
              height: 760,
              borderRadius: 30,
              border: '1.5px dashed rgba(255,240,225,0.10)',
              scale: String(s),
              rotate: `${(1 - grow) * (ring + 1) * 2}deg`,
              opacity: 1 - push,
            }}
          />
        )
      })}
      <div
        style={{
          scale: String(grow * (1 + push * 0.9)),
          translate: `0 ${push * 300}px`,
        }}
      >
        <DarkWindow width={1240} height={760} favicons={favicons} tone="warm" />
      </div>
      <div
        style={{
          position: 'absolute',
          left: 170,
          top: 170,
          ...popIn(frame, 64, 0.6),
        }}
      >
        <Tile
          style={{
            padding: '18px 40px 22px 34px',
            borderRadius: 26,
            gap: 22,
            alignItems: 'baseline',
          }}
        >
          <span
            style={{
              fontFamily: font.mono,
              fontWeight: 500,
              fontSize: 96,
              letterSpacing: '-0.05em',
              color: color.onDark,
              fontVariantNumeric: 'tabular-nums',
              minWidth: 120,
              textAlign: 'right',
            }}
          >
            {count}
          </span>
          <span
            style={{
              fontFamily: font.sans,
              fontWeight: 700,
              fontSize: 64,
              letterSpacing: '-0.03em',
              color: color.accentBright,
            }}
          >
            tabs open
          </span>
        </Tile>
      </div>
    </AbsoluteFill>
  )
}

/* ------------------------------------------------------------------ */
/* 5. Copy, paste, repeat                                              */
/* ------------------------------------------------------------------ */

// The launch video's window scramble, mirrored left to right.
const CHAOS_WINDOWS = [
  { x: 1100, y: 90, w: 760, h: 470, v: 'chart', from: [400, -80] },
  { x: 60, y: 60, w: 820, h: 560, v: 'list', from: [-500, -120] },
  { x: 540, y: 300, w: 820, h: 500, v: 'board', from: [0, 500] },
  { x: 60, y: 560, w: 760, h: 470, v: 'doc', from: [-500, 300] },
  { x: 1100, y: 600, w: 700, h: 420, v: 'list', from: [500, 300] },
] as const

/** Where the cursor clicks, and the context menu that opens there. */
const MENUS: readonly { at: number; x: number; y: number; items: string[] }[] =
  [
    { at: 22, x: 1280, y: 228, items: ['Copy', 'Share', 'Download'] },
    { at: 50, x: 520, y: 288, items: ['Paste'] },
    { at: 76, x: 960, y: 608, items: ['Export CSV', 'Copy'] },
  ]

export const SceneChaos: FC = () => {
  const frame = useCurrentFrame()
  const clicks = cues('chaos')
  const dim = ramp(frame, 84, 100)
  const cursor = along(frame, [
    { f: 0, x: 1520, y: 900 },
    ...MENUS.map((m) => ({ f: m.at - 4, x: m.x, y: m.y })),
    { f: 100, x: 620, y: 900 },
  ])
  return (
    <AbsoluteFill>
      <AbsoluteFill style={{ opacity: 1 - dim * 0.75 }}>
        {CHAOS_WINDOWS.map((win, i) => {
          const t = pop(frame, i * 4, 110)
          return (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: static layout
              key={i}
              style={{
                position: 'absolute',
                left:
                  win.x + win.from[0] * (1 - t) + Math.cos(frame / 40 + i) * 6,
                top: win.y + win.from[1] * (1 - t),
                opacity: ramp(frame, i * 4, i * 4 + 10),
              }}
            >
              <DarkWindow
                width={win.w}
                height={win.h}
                variant={win.v}
                tone="warm"
                favicons={TAB_ICONS.slice(i + 2, i + 8).map((id) => (
                  <AppIcon key={id} id={id} size={22} radius={5} />
                ))}
              />
            </div>
          )
        })}
        {MENUS.map((menu) => {
          const p = pop(frame, menu.at)
          const gone = ramp(frame, menu.at + 18, menu.at + 24)
          if (frame < menu.at) return null
          return (
            <div
              key={menu.at}
              style={{
                position: 'absolute',
                left: menu.x + 18,
                top: menu.y + 14,
                borderRadius: 14,
                background: '#fbf8f5',
                border: '1px solid rgba(24,24,27,0.08)',
                padding: 8,
                minWidth: 240,
                boxShadow: '0 18px 44px rgba(0,0,0,0.45)',
                scale: String(0.7 + 0.3 * p),
                transformOrigin: '0 0',
                opacity: 1 - gone,
              }}
            >
              {menu.items.map((item, j) => {
                const chosen = j === 0
                return (
                  <div
                    key={item}
                    style={{
                      fontFamily: font.sans,
                      fontSize: 26,
                      fontWeight: 500,
                      color: chosen ? '#ffffff' : color.ink2,
                      padding: '8px 16px',
                      borderRadius: 8,
                      background: chosen ? color.accent : undefined,
                    }}
                  >
                    {item}
                  </div>
                )
              })}
            </div>
          )
        })}
        <Cursor x={cursor.x} y={cursor.y} clicks={clicks} opacity={1 - dim} />
      </AbsoluteFill>
      <AbsoluteFill
        style={{
          alignItems: 'center',
          justifyContent: 'center',
          flexDirection: 'column',
        }}
      >
        <MaskLine text="Copy, paste," start={86} size={150} />
        <MaskLine text="repeat." start={93} size={150} accent />
      </AbsoluteFill>
    </AbsoluteFill>
  )
}

/* ------------------------------------------------------------------ */
/* 6. The hours it costs                                               */
/* ------------------------------------------------------------------ */

const PEOPLE = [
  { x: 560, y: 360 },
  { x: 820, y: 290 },
  { x: 1100, y: 340 },
  { x: 1360, y: 420 },
  { x: 470, y: 620 },
  { x: 760, y: 560 },
  { x: 1040, y: 620 },
  { x: 1320, y: 700 },
  { x: 640, y: 840 },
  { x: 940, y: 860 },
  { x: 1220, y: 900 },
]

const LINKS: readonly [number, number][] = [
  [0, 1],
  [1, 2],
  [2, 3],
  [0, 4],
  [4, 5],
  [5, 6],
  [6, 7],
  [1, 5],
  [2, 6],
  [3, 7],
  [4, 8],
  [8, 9],
  [9, 10],
  [6, 9],
  [7, 10],
]

export const SceneHours: FC = () => {
  const frame = useCurrentFrame()
  const converge = ramp(frame, 76, 104, 0, 1, easeInOut)
  const pos = (i: number) => ({
    x: PEOPLE[i].x + (960 - PEOPLE[i].x) * converge,
    y: PEOPLE[i].y + (600 - PEOPLE[i].y) * converge,
  })
  return (
    <AbsoluteFill style={{ opacity: 1 - converge * 0.8 }}>
      <svg
        aria-hidden="true"
        width={1920}
        height={1080}
        style={{ position: 'absolute', inset: 0 }}
      >
        {LINKS.map(([a, b], i) => {
          const pa = pos(a)
          const pb = pos(b)
          const t = ramp(frame, 18 + i * 2, 34 + i * 2)
          return (
            <line
              // biome-ignore lint/suspicious/noArrayIndexKey: static links
              key={i}
              x1={pa.x}
              y1={pa.y}
              x2={pa.x + (pb.x - pa.x) * t}
              y2={pa.y + (pb.y - pa.y) * t}
              stroke="rgba(255,196,160,0.38)"
              strokeWidth={2.5}
              strokeDasharray="8 10"
              strokeDashoffset={-frame * 1.5}
            />
          )
        })}
      </svg>
      {PEOPLE.map((_, i) => {
        const p = pos(i)
        const clock = pop(frame, 26 + i * 3)
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: static nodes
          <div key={i}>
            <div
              style={{
                position: 'absolute',
                left: p.x - 36,
                top: p.y - 36,
                width: 72,
                height: 72,
                borderRadius: 36,
                background: '#f4ece4',
                border: `4px solid ${color.accentBright}`,
                boxSizing: 'border-box',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                boxShadow: '0 10px 30px rgba(0,0,0,0.4)',
                ...popIn(frame, i * 2, 0.3),
              }}
            >
              <Icon
                name="user"
                size={34}
                color={color.ink2}
                strokeWidth={2.2}
              />
            </div>
            <div
              style={{
                position: 'absolute',
                left: p.x + 22,
                top: p.y - 64,
                width: 48,
                height: 48,
                borderRadius: 24,
                background: color.accent,
                boxShadow: '0 6px 16px rgba(0,0,0,0.35)',
                scale: String(clock),
                opacity: clock > 0.02 ? 1 : 0,
              }}
            >
              <div
                style={{
                  position: 'absolute',
                  left: 23,
                  top: 8,
                  width: 3,
                  height: 17,
                  borderRadius: 2,
                  background: '#ffffff',
                  transformOrigin: '1.5px 16px',
                  rotate: `${frame * 22 + i * 40}deg`,
                }}
              />
              <div
                style={{
                  position: 'absolute',
                  left: 23,
                  top: 13,
                  width: 3,
                  height: 12,
                  borderRadius: 2,
                  background: '#ffffff',
                  transformOrigin: '1.5px 11px',
                  rotate: `${frame * 2 + i * 70}deg`,
                }}
              />
            </div>
          </div>
        )
      })}
      <div
        style={{
          position: 'absolute',
          top: 96,
          left: 0,
          right: 0,
          display: 'flex',
          justifyContent: 'center',
          gap: 26,
          opacity: 1 - converge,
        }}
      >
        <MaskLine text="Hours lost" start={36} size={84} />
        <MaskLine text="every week." start={42} size={84} accent />
      </div>
    </AbsoluteFill>
  )
}
