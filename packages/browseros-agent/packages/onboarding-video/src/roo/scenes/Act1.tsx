/**
 * @license
 * Copyright 2026 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Act 1, the problem, designed for Roo: a Roo window whose tabs pile up
 * while a counter runs, a workday of copying rows from a page into a sheet
 * while the clock spins, and a to-do list that grows faster than it gets
 * ticked off. Set in left-aligned sans with mono counters on the night stage.
 */

import type { CSSProperties, FC, ReactNode } from 'react'
import { AbsoluteFill, useCurrentFrame } from 'remotion'
import { Cursor } from '../components/stage'
import { along, easeInOut, ramp, seeded, settle } from '../motion'
import { color, font } from '../theme'
import { sceneById } from '../timeline'
import { AppIcon, type AppIconId, Icon, RooMark } from '../ui/marks'

const clicksOf = (id: 'tabs' | 'repeat') => sceneById(id)?.cues?.click ?? []

/* ------------------------------------------------------------------ */
/* Type for the act: words rising out of a mask, mono kickers          */
/* ------------------------------------------------------------------ */

const MaskLine: FC<{
  words: readonly { text: string; accent?: boolean }[]
  start: number
  size: number
  stagger?: number
  style?: CSSProperties
}> = ({ words, start, size, stagger = 3, style }) => {
  const frame = useCurrentFrame()
  return (
    <div
      style={{
        fontFamily: font.sans,
        fontWeight: 700,
        fontSize: size,
        lineHeight: 1.04,
        letterSpacing: '-0.035em',
        color: color.onDark,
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
              paddingBottom: size * 0.08,
              marginBottom: -size * 0.08,
            }}
          >
            <span
              style={{
                display: 'inline-block',
                translate: `0 ${(1 - t) * 110}%`,
                color: word.accent ? color.accentBright : undefined,
              }}
            >
              {word.text}
              {i < words.length - 1 ? ' ' : ''}
            </span>
          </span>
        )
      })}
    </div>
  )
}

const Kicker: FC<{
  children: ReactNode
  start: number
  style?: CSSProperties
}> = ({ children, start, style }) => {
  const frame = useCurrentFrame()
  return (
    <div
      style={{
        fontFamily: font.mono,
        fontSize: 24,
        letterSpacing: '0.22em',
        textTransform: 'uppercase',
        color: color.onDarkMuted,
        opacity: ramp(frame, start, start + 10),
        ...style,
      }}
    >
      {children}
    </div>
  )
}

const words = (text: string, accentFrom = Number.POSITIVE_INFINITY) =>
  text.split(' ').map((w, i) => ({ text: w, accent: i >= accentFrom }))

/* ------------------------------------------------------------------ */
/* 1. Tabs pile up                                                     */
/* ------------------------------------------------------------------ */

const TAB_APPS: readonly { app: AppIconId; title: string }[] = [
  { app: 'gmail', title: 'Inbox (214)' },
  { app: 'slack', title: '#launch' },
  { app: 'notion', title: 'Q3 plan' },
  { app: 'jira', title: 'Sprint board' },
  { app: 'google_calendar', title: 'This week' },
  { app: 'github', title: 'Pull requests' },
  { app: 'stripe', title: 'Payments' },
  { app: 'google_drive', title: 'Reports' },
  { app: 'microsoft_teams', title: 'Standup' },
  { app: 'figma', title: 'Design review' },
  { app: 'linkedin', title: 'Messages' },
  { app: 'outlook', title: 'Vendor thread' },
]

const WIN = { left: 110, top: 150, width: 1200, height: 780 }
const STRIP_START = 118
const STRIP_END = WIN.width - 70

/** Frames at which each new tab opens (the first tab is open from 0). */
function tabOpenings(): number[] {
  const cues = clicksOf('tabs')
  const rush = Array.from({ length: 30 }, (_, i) => 72 + i * 1.3)
  return [...cues, ...rush]
}

const PagePreview: FC<{ index: number }> = ({ index }) => {
  const tab = TAB_APPS[index % TAB_APPS.length]
  const variant = index % 3
  const bar = (w: number | string, h = 16, o = 1): CSSProperties => ({
    width: w,
    height: h,
    borderRadius: h / 2,
    background: color.muted,
    opacity: o,
  })
  return (
    <div style={{ position: 'absolute', inset: 0, padding: '34px 40px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
        <AppIcon id={tab.app} size={52} radius={14} />
        <div
          style={{
            fontFamily: font.sans,
            fontWeight: 700,
            fontSize: 34,
            color: color.ink,
            letterSpacing: '-0.02em',
          }}
        >
          {tab.title}
        </div>
      </div>
      <div style={{ marginTop: 34, display: 'flex', gap: 24 }}>
        {variant === 0 ? (
          <div
            style={{
              flex: 1,
              display: 'flex',
              flexDirection: 'column',
              gap: 0,
            }}
          >
            {Array.from({ length: 7 }, (_, r) => (
              <div
                // biome-ignore lint/suspicious/noArrayIndexKey: skeleton rows
                key={r}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 18,
                  height: 66,
                  borderBottom: `1px solid ${color.border}`,
                }}
              >
                <div
                  style={{
                    width: 36,
                    height: 36,
                    borderRadius: 18,
                    background: `hsl(${(index * 47 + r * 61) % 360} 60% 88%)`,
                  }}
                />
                <div style={bar(160 + seeded(index * 9 + r) * 120)} />
                <div style={{ flex: 1 }} />
                <div style={bar(90, 14, 0.8)} />
              </div>
            ))}
          </div>
        ) : variant === 1 ? (
          [0, 1, 2].map((c) => (
            <div
              key={c}
              style={{
                flex: 1,
                background: color.muted,
                borderRadius: 18,
                padding: 18,
                display: 'flex',
                flexDirection: 'column',
                gap: 14,
              }}
            >
              <div style={{ ...bar(110, 14), background: '#e4e1dd' }} />
              {Array.from({ length: 3 + ((index + c) % 2) }, (_, k) => (
                <div
                  // biome-ignore lint/suspicious/noArrayIndexKey: skeleton cards
                  key={k}
                  style={{
                    height: 86,
                    borderRadius: 14,
                    background: '#ffffff',
                    boxShadow: '0 2px 6px rgba(24,24,27,0.06)',
                  }}
                />
              ))}
            </div>
          ))
        ) : (
          <div
            style={{
              flex: 1,
              display: 'flex',
              flexDirection: 'column',
              gap: 22,
            }}
          >
            <div style={bar('70%', 22)} />
            <div style={bar('92%')} />
            <div style={bar('85%')} />
            <div style={bar('88%')} />
            <div
              style={{
                height: 220,
                borderRadius: 18,
                background: `linear-gradient(135deg, hsl(${(index * 53) % 360} 70% 92%), ${color.muted})`,
              }}
            />
            <div style={bar('76%')} />
          </div>
        )}
      </div>
    </div>
  )
}

export const SceneTabs: FC = () => {
  const frame = useCurrentFrame()
  const openings = tabOpenings()
  const grow = openings.map((f) => ramp(frame, f, f + 5))
  const count = 1 + openings.filter((f) => frame >= f).length
  const effective = 1 + grow.reduce((a, b) => a + b, 0)
  const avail = STRIP_END - STRIP_START
  const tabW = Math.max(26, Math.min(232, avail / effective))
  const active = count - 1
  const bump =
    1 +
    0.06 *
      (1 -
        ramp(
          frame,
          openings[active - 1] ?? -99,
          (openings[active - 1] ?? -99) + 6,
        ))
  const enter = settle(frame, 0)
  const push = ramp(frame, 0, 120, 1, 1.05, easeInOut)

  let x = STRIP_START
  const tabs = Array.from({ length: count }, (_, i) => {
    const factor = i === 0 ? 1 : grow[i - 1]
    const left = x
    const width = tabW * factor
    x += width
    return { i, left, width }
  })

  return (
    <AbsoluteFill style={{ scale: String(push) }}>
      <div
        style={{
          position: 'absolute',
          left: WIN.left,
          top: WIN.top,
          width: WIN.width,
          height: WIN.height,
          borderRadius: 22,
          overflow: 'hidden',
          background: '#ffffff',
          boxShadow:
            '0 60px 120px rgba(0,0,0,0.55), 0 0 0 1px rgba(255,255,255,0.06)',
          transform: `perspective(2600px) rotateY(${14 - enter * 4}deg) rotateX(3deg) translateY(${(1 - enter) * 60}px)`,
          transformOrigin: 'left center',
          opacity: ramp(frame, 0, 8),
        }}
      >
        <div
          style={{
            position: 'relative',
            height: 64,
            background: color.accent,
          }}
        >
          <div
            style={{
              position: 'absolute',
              left: 24,
              top: 24,
              display: 'flex',
              gap: 12,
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
          <div
            style={{
              position: 'absolute',
              left: STRIP_START,
              top: 0,
              width: avail,
              height: 64,
              overflow: 'hidden',
            }}
          >
            {tabs.map(({ i, left, width }) => {
              const isActive = i === active
              const app = TAB_APPS[i % TAB_APPS.length]
              const iconSize = width < 44 ? 18 : 24
              return (
                <div
                  key={i}
                  style={{
                    position: 'absolute',
                    left: left - STRIP_START,
                    top: 16,
                    width,
                    height: 48,
                    borderRadius: '13px 13px 0 0',
                    background: isActive ? '#ffffff' : 'rgba(255,255,255,0.20)',
                    borderRight: isActive
                      ? 'none'
                      : '1px solid rgba(255,255,255,0.28)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: width < 60 ? 'center' : 'flex-start',
                    gap: 10,
                    padding: width < 60 ? 0 : '0 14px',
                    overflow: 'hidden',
                    boxSizing: 'border-box',
                  }}
                >
                  <AppIcon id={app.app} size={iconSize} radius={6} />
                  {width > 120 ? (
                    <span
                      style={{
                        fontFamily: font.sans,
                        fontWeight: 500,
                        fontSize: 20,
                        whiteSpace: 'nowrap',
                        color: isActive ? color.ink2 : 'rgba(255,255,255,0.95)',
                      }}
                    >
                      {app.title}
                    </span>
                  ) : null}
                </div>
              )
            })}
          </div>
          <div
            style={{
              position: 'absolute',
              right: 22,
              top: 20,
              opacity: 0.9,
            }}
          >
            <Icon name="plus" size={28} color="#ffffff" />
          </div>
        </div>
        <div
          style={{
            height: 68,
            display: 'flex',
            alignItems: 'center',
            gap: 18,
            padding: '0 22px',
            borderBottom: `1px solid ${color.border}`,
          }}
        >
          <Icon name="arrow-left" size={26} color={color.ink2} />
          <Icon name="arrow-right" size={26} color="#b4b4bb" />
          <Icon name="rotate-cw" size={24} color={color.ink2} />
          <div
            style={{
              flex: 1,
              height: 42,
              borderRadius: 21,
              background: color.muted,
              display: 'flex',
              alignItems: 'center',
              gap: 12,
              padding: '0 18px',
            }}
          >
            <Icon name="search" size={20} color={color.mutedFg} />
            <div
              style={{
                width: 180 + seeded(active) * 160,
                height: 12,
                borderRadius: 6,
                background: '#dedbd7',
              }}
            />
          </div>
          <RooMark size={34} radius={9} />
          <Icon name="ellipsis" size={24} color={color.ink2} />
        </div>
        <div style={{ position: 'relative', height: WIN.height - 132 }}>
          <div
            key={active}
            style={{ position: 'absolute', inset: 0, opacity: 1 }}
          >
            <PagePreview index={active} />
          </div>
        </div>
      </div>

      <div style={{ position: 'absolute', left: 1410, top: 210, width: 440 }}>
        <Kicker start={6}>Tabs open</Kicker>
        <div
          style={{
            marginTop: 6,
            fontFamily: font.mono,
            fontWeight: 500,
            fontSize: 230,
            lineHeight: 1,
            letterSpacing: '-0.06em',
            color: count > 24 ? color.accentBright : color.onDark,
            fontVariantNumeric: 'tabular-nums',
            scale: String(bump),
            transformOrigin: 'left center',
            opacity: ramp(frame, 4, 12),
          }}
        >
          {String(count).padStart(2, '0')}
        </div>
        <MaskLine
          words={words('Work happens in tabs.', 3)}
          start={18}
          size={66}
          style={{ marginTop: 70 }}
        />
        <MaskLine
          words={words('Dozens of them.')}
          start={58}
          size={40}
          stagger={2}
          style={{ marginTop: 18, fontWeight: 500, color: color.onDarkMuted }}
        />
      </div>
    </AbsoluteFill>
  )
}

/* ------------------------------------------------------------------ */
/* 2. Copy. Paste. Repeat.                                             */
/* ------------------------------------------------------------------ */

const PEOPLE = [
  { name: 'Maya Chen', org: 'Northwind', mail: 'maya@northwind.example' },
  { name: 'Arjun Patel', org: 'Contoso', mail: 'arjun@contoso.example' },
  { name: 'Sofia Rossi', org: 'Fabrikam', mail: 'sofia@fabrikam.example' },
  { name: 'Liam Walsh', org: 'Tailspin', mail: 'liam@tailspin.example' },
  { name: 'Hana Sato', org: 'Litware', mail: 'hana@litware.example' },
  { name: 'Diego Alvarez', org: 'Adatum', mail: 'diego@adatum.example' },
  { name: 'Nora Lind', org: 'Wingtip', mail: 'nora@wingtip.example' },
]
const EARLIER = [
  { name: 'Ava Brooks', org: 'Proseware', mail: 'ava@proseware.example' },
  { name: 'Kenji Mori', org: 'Relecloud', mail: 'kenji@relecloud.example' },
  { name: 'Lena Fischer', org: 'Coho', mail: 'lena@coho.example' },
  { name: 'Omar Haddad', org: 'Fourth', mail: 'omar@fourth.example' },
]
/** Rows of the page copied in turn (one per copy/paste pair of clicks). */
const COPIED = [2, 3, 4]
const FIRST_ROW = 208

const CARD_TOP = 250
const CARD_H = 600
const PAGE = { left: 120, width: 760 }
const SHEET = { left: 1040, width: 760 }
const PAGE_ROW_TOP = CARD_TOP + 170
const PAGE_ROW_H = 60
const SHEET_ROW_TOP = CARD_TOP + 170
const SHEET_ROW_H = 50

const KeyCap: FC<{ label: string; x: number; y: number; at: number }> = ({
  label,
  x,
  y,
  at,
}) => {
  const frame = useCurrentFrame()
  const d = frame - at
  if (d < 0 || d > 16) return null
  const t = ramp(frame, at, at + 4)
  const out = ramp(frame, at + 10, at + 16)
  return (
    <div
      style={{
        position: 'absolute',
        left: x + 34,
        top: y - 66,
        padding: '8px 16px',
        borderRadius: 12,
        background: '#ffffff',
        border: `2px solid ${color.accent}`,
        boxShadow: '0 10px 24px rgba(0,0,0,0.35)',
        fontFamily: font.mono,
        fontWeight: 500,
        fontSize: 30,
        color: color.ink,
        opacity: t * (1 - out),
        scale: String(0.8 + 0.2 * t),
        zIndex: 60,
      }}
    >
      {label}
    </div>
  )
}

const Clock: FC<{ minutes: number }> = ({ minutes }) => {
  const hourAngle = ((minutes / 60) % 12) * 30
  const minuteAngle = (minutes % 60) * 6
  const hand = (angle: number, length: number, width: number, fill: string) => (
    <line
      x1={60}
      y1={60}
      x2={60 + Math.sin((angle * Math.PI) / 180) * length}
      y2={60 - Math.cos((angle * Math.PI) / 180) * length}
      stroke={fill}
      strokeWidth={width}
      strokeLinecap="round"
    />
  )
  return (
    <svg aria-hidden="true" width={120} height={120} viewBox="0 0 120 120">
      <circle
        cx={60}
        cy={60}
        r={54}
        fill={color.nightCard}
        stroke="rgba(255,255,255,0.18)"
        strokeWidth={3}
      />
      {Array.from({ length: 12 }, (_, i) => {
        const a = (i / 12) * Math.PI * 2
        return (
          <line
            // biome-ignore lint/suspicious/noArrayIndexKey: clock ticks
            key={i}
            x1={60 + Math.sin(a) * 44}
            y1={60 - Math.cos(a) * 44}
            x2={60 + Math.sin(a) * 49}
            y2={60 - Math.cos(a) * 49}
            stroke="rgba(255,255,255,0.4)"
            strokeWidth={i % 3 === 0 ? 3 : 1.5}
          />
        )
      })}
      {hand(hourAngle, 28, 5, color.onDark)}
      {hand(minuteAngle, 40, 3, color.accentBright)}
      <circle cx={60} cy={60} r={5} fill={color.accentBright} />
    </svg>
  )
}

export const SceneRepeat: FC = () => {
  const frame = useCurrentFrame()
  const clicks = clicksOf('repeat')
  const copyAt = [clicks[0], clicks[2], clicks[4]]
  const pasteAt = [clicks[1], clicks[3], clicks[5]]

  const minutes = ramp(frame, 0, 128, 9 * 60, 17 * 60 + 40, easeInOut)
  const hh = Math.floor(minutes / 60)
  const mm = Math.floor(minutes % 60)
  const timeIcon = hh < 14 ? 'sun' : hh < 17 ? 'sunset' : 'moon'

  const pageRowY = (r: number) => PAGE_ROW_TOP + r * PAGE_ROW_H + PAGE_ROW_H / 2
  const sheetRowY = (k: number) =>
    SHEET_ROW_TOP + k * SHEET_ROW_H + SHEET_ROW_H / 2
  const pasteRow = (n: number) => EARLIER.length + n

  const points = [{ f: 0, x: 980, y: 980 }]
  COPIED.forEach((row, n) => {
    points.push({ f: copyAt[n] - 2, x: PAGE.left + 330, y: pageRowY(row) })
    points.push({ f: copyAt[n] + 3, x: PAGE.left + 330, y: pageRowY(row) })
    points.push({
      f: pasteAt[n] - 2,
      x: SHEET.left + 220,
      y: sheetRowY(pasteRow(n)),
    })
    points.push({
      f: pasteAt[n] + 3,
      x: SHEET.left + 220,
      y: sheetRowY(pasteRow(n)),
    })
  })
  const cursor = along(frame, points)

  const selected = COPIED.findIndex(
    (_, n) => frame >= copyAt[n] && frame < pasteAt[n] + 4,
  )
  const pasted = pasteAt.filter((f) => frame >= f).length
  const sheetRows = [
    ...EARLIER,
    ...COPIED.slice(0, pasted).map((r) => PEOPLE[r]),
  ]
  const activeRow = sheetRows.length

  const card: CSSProperties = {
    position: 'absolute',
    top: CARD_TOP,
    height: CARD_H,
    borderRadius: 22,
    background: '#ffffff',
    boxShadow: '0 50px 100px rgba(0,0,0,0.5)',
    overflow: 'hidden',
  }
  const cardIn = (start: number): CSSProperties => {
    const t = settle(frame, start)
    return {
      opacity: ramp(frame, start, start + 8),
      translate: `0 ${(1 - t) * 50}px`,
    }
  }

  return (
    <AbsoluteFill>
      <div
        style={{
          position: 'absolute',
          left: 120,
          top: 86,
          display: 'flex',
          alignItems: 'center',
          gap: 26,
          opacity: ramp(frame, 0, 8),
        }}
      >
        <Clock minutes={minutes} />
        <div>
          <Kicker start={0}>Monday</Kicker>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 16,
              fontFamily: font.mono,
              fontSize: 64,
              fontWeight: 500,
              color: color.onDark,
              fontVariantNumeric: 'tabular-nums',
              letterSpacing: '-0.03em',
            }}
          >
            {`${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`}
            <Icon name={timeIcon} size={44} color={color.accentBright} />
          </div>
        </div>
      </div>
      <div
        style={{
          position: 'absolute',
          right: 120,
          top: 96,
          display: 'flex',
          gap: 26,
          alignItems: 'baseline',
        }}
      >
        {['Copy.', 'Paste.', 'Repeat.'].map((word, i) => {
          const at = i === 2 ? copyAt[1] : i === 0 ? copyAt[0] : pasteAt[0]
          return (
            <MaskLine
              key={word}
              words={[{ text: word, accent: i === 2 }]}
              start={at - 2}
              size={92}
            />
          )
        })}
      </div>

      <div
        style={{ ...card, left: PAGE.left, width: PAGE.width, ...cardIn(2) }}
      >
        <div
          style={{
            height: 56,
            background: color.muted,
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            padding: '0 22px',
            borderBottom: `1px solid ${color.border}`,
          }}
        >
          <Icon name="globe" size={22} color={color.mutedFg} />
          <span
            style={{
              fontFamily: font.sans,
              fontSize: 21,
              color: color.mutedFg,
            }}
          >
            conf.example/speakers
          </span>
        </div>
        <div
          style={{
            padding: '26px 30px 0',
            fontFamily: font.sans,
            fontWeight: 700,
            fontSize: 38,
            color: color.ink,
            letterSpacing: '-0.02em',
          }}
        >
          Speakers
        </div>
        {PEOPLE.map((p, r) => {
          const isSel = selected >= 0 && COPIED[selected] === r
          const done = COPIED.slice(0, pasted).includes(r)
          return (
            <div
              key={p.name}
              style={{
                position: 'absolute',
                left: 18,
                right: 18,
                top: PAGE_ROW_TOP - CARD_TOP + r * PAGE_ROW_H,
                height: PAGE_ROW_H - 6,
                borderRadius: 12,
                display: 'flex',
                alignItems: 'center',
                gap: 18,
                padding: '0 14px',
                background: isSel ? 'rgba(59,130,246,0.16)' : 'transparent',
                outline: isSel ? '2px solid rgba(59,130,246,0.55)' : 'none',
              }}
            >
              <div
                style={{
                  width: 38,
                  height: 38,
                  borderRadius: 19,
                  background: `hsl(${(r * 67 + 20) % 360} 65% 86%)`,
                  flexShrink: 0,
                }}
              />
              <span
                style={{
                  fontFamily: font.sans,
                  fontWeight: 600,
                  fontSize: 25,
                  color: color.ink,
                  width: 220,
                  flexShrink: 0,
                }}
              >
                {p.name}
              </span>
              <span
                style={{
                  fontFamily: font.sans,
                  fontSize: 22,
                  color: color.mutedFg,
                  width: 130,
                  flexShrink: 0,
                }}
              >
                {p.org}
              </span>
              <span
                style={{
                  fontFamily: font.mono,
                  fontSize: 18,
                  color: color.mutedFg,
                }}
              >
                {p.mail}
              </span>
              {done ? (
                <div style={{ position: 'absolute', right: 14, top: 16 }}>
                  <Icon name="check" size={22} color={color.emerald} />
                </div>
              ) : null}
            </div>
          )
        })}
      </div>

      <div
        style={{ ...card, left: SHEET.left, width: SHEET.width, ...cardIn(6) }}
      >
        <div
          style={{
            height: 56,
            background: '#e8f3ec',
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            padding: '0 22px',
            borderBottom: `1px solid ${color.border}`,
          }}
        >
          <Icon name="file-spreadsheet" size={24} color={color.emerald} />
          <span
            style={{
              fontFamily: font.sans,
              fontWeight: 600,
              fontSize: 21,
              color: color.ink2,
            }}
          >
            speakers.xlsx
          </span>
        </div>
        <div
          style={{
            height: 64,
            display: 'flex',
            alignItems: 'center',
            gap: 18,
            padding: '0 22px',
            fontFamily: font.mono,
            fontSize: 20,
            color: color.mutedFg,
          }}
        >
          <span
            style={{
              padding: '4px 12px',
              borderRadius: 8,
              border: `1px solid ${color.border}`,
              color: color.ink2,
            }}
          >
            A{FIRST_ROW + activeRow}
          </span>
          <span style={{ fontStyle: 'italic' }}>fx</span>
          <span
            style={{
              flex: 1,
              height: 34,
              borderRadius: 8,
              background: color.muted,
            }}
          />
        </div>
        <div
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            top: SHEET_ROW_TOP - CARD_TOP - SHEET_ROW_H,
            height: SHEET_ROW_H,
            display: 'flex',
            background: color.muted,
            borderTop: `1px solid ${color.border}`,
            borderBottom: `1px solid ${color.border}`,
            fontFamily: font.sans,
            fontWeight: 600,
            fontSize: 20,
            color: color.mutedFg,
            alignItems: 'center',
          }}
        >
          <span style={{ width: 80, textAlign: 'center' }} />
          <span style={{ width: 220, paddingLeft: 14 }}>A · Name</span>
          <span style={{ width: 170, paddingLeft: 14 }}>B · Company</span>
          <span style={{ paddingLeft: 14 }}>C · Email</span>
        </div>
        {Array.from({ length: 8 }, (_, k) => {
          const row = sheetRows[k]
          const fresh = k >= EARLIER.length
          const pasteFrame = fresh ? (pasteAt[k - EARLIER.length] ?? -99) : -99
          const flash = fresh ? 1 - ramp(frame, pasteFrame, pasteFrame + 14) : 0
          return (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: sheet rows
              key={k}
              style={{
                position: 'absolute',
                left: 0,
                right: 0,
                top: SHEET_ROW_TOP - CARD_TOP + k * SHEET_ROW_H,
                height: SHEET_ROW_H,
                display: 'flex',
                alignItems: 'center',
                borderBottom: `1px solid ${color.border}`,
                background:
                  row && fresh
                    ? `rgba(233,111,55,${0.18 * flash})`
                    : 'transparent',
                fontFamily: font.sans,
                fontSize: 21,
                color: fresh ? color.ink : color.mutedFg,
              }}
            >
              <span
                style={{
                  width: 80,
                  textAlign: 'center',
                  fontFamily: font.mono,
                  fontSize: 18,
                  color: color.mutedFg,
                  alignSelf: 'stretch',
                  lineHeight: `${SHEET_ROW_H}px`,
                  background: color.muted,
                }}
              >
                {FIRST_ROW + k}
              </span>
              {k === activeRow ? (
                <span
                  style={{
                    marginLeft: 6,
                    width: 210,
                    height: SHEET_ROW_H - 10,
                    border: `3px solid ${color.emerald}`,
                    borderRadius: 3,
                  }}
                />
              ) : row ? (
                <>
                  <span style={{ width: 220, paddingLeft: 14 }}>
                    {row.name}
                  </span>
                  <span style={{ width: 170, paddingLeft: 14 }}>{row.org}</span>
                  <span
                    style={{
                      paddingLeft: 14,
                      fontFamily: font.mono,
                      fontSize: 17,
                    }}
                  >
                    {row.mail}
                  </span>
                </>
              ) : null}
            </div>
          )
        })}
      </div>

      {COPIED.map((_, n) => (
        <KeyCap
          // biome-ignore lint/suspicious/noArrayIndexKey: one pair per row
          key={`c${n}`}
          label="⌘ C"
          x={PAGE.left + 330}
          y={pageRowY(COPIED[n])}
          at={copyAt[n]}
        />
      ))}
      {COPIED.map((_, n) => (
        <KeyCap
          // biome-ignore lint/suspicious/noArrayIndexKey: one pair per row
          key={`v${n}`}
          label="⌘ V"
          x={SHEET.left + 220}
          y={sheetRowY(pasteRow(n))}
          at={pasteAt[n]}
        />
      ))}
      <Cursor x={cursor.x} y={cursor.y} clicks={clicks} />

      <div
        style={{
          position: 'absolute',
          left: 0,
          right: 0,
          top: CARD_TOP + CARD_H + 44,
          textAlign: 'center',
          fontFamily: font.mono,
          fontSize: 26,
          letterSpacing: '0.04em',
          color: color.onDarkMuted,
          opacity: ramp(frame, 70, 82),
        }}
      >
        row {FIRST_ROW + activeRow} of a few hundred
      </div>
    </AbsoluteFill>
  )
}

/* ------------------------------------------------------------------ */
/* 3. The list only grows                                              */
/* ------------------------------------------------------------------ */

const TASKS = [
  'Send the weekly report',
  'Renew the team domain',
  'Reply to Dana about the venue',
  'Update the pricing sheet',
  'Pull last month’s invoices',
  'Book flights for the offsite',
  'Compare three vendor quotes',
  'Fill in the expense form',
  'Check competitor prices',
  'Export leads from the CRM',
  'Chase the unpaid invoice',
  'Find speakers for the panel',
  'Summarise the board deck',
  'Move the standup notes',
  'Answer the support backlog',
  'Clean up the shared drive',
  'Draft the hiring post',
  'Reconcile the card statements',
  'Collect feedback from beta users',
  'Rebook the meeting room',
  'Check the contract renewals',
  'Archive old project tickets',
  'List gift ideas for the team',
  'Copy order numbers into the sheet',
  'Track down the missing receipts',
]
const PRESENT = 5
const ADD_FRAMES = [
  8, 16, 23, 29, 34, 39, 43, 47, 51, 54, 57, 60, 63, 66, 68, 70, 72, 74, 76, 78,
]
/** Earliest tasks get ticked off, one at a time. */
const CHECKS: readonly { task: number; at: number }[] = [
  { task: 0, at: 24 },
  { task: 1, at: 50 },
  { task: 2, at: 76 },
]
const TODO = { left: 640, top: 130, width: 720, height: 850 }
const TODO_HEADER = 150
const TODO_ROW = 66

export const SceneTodo: FC = () => {
  const frame = useCurrentFrame()
  const insertedAt = TASKS.map((_, i) =>
    i < PRESENT ? -100 + i : (ADD_FRAMES[i - PRESENT] ?? 9999),
  )
  const inserted = insertedAt.filter((f) => frame >= f).length
  const done = CHECKS.filter((c) => frame >= c.at).length
  const toGo = inserted - done
  const enter = settle(frame, 0)

  return (
    <AbsoluteFill>
      <div style={{ position: 'absolute', left: 110, top: 380, width: 500 }}>
        <MaskLine words={words('The list')} start={14} size={84} />
        <MaskLine
          words={words('only grows.', 0)}
          start={20}
          size={84}
          style={{ marginTop: 4 }}
        />
      </div>

      <div
        style={{
          position: 'absolute',
          left: TODO.left,
          top: TODO.top,
          width: TODO.width,
          height: TODO.height,
          borderRadius: 26,
          background: '#ffffff',
          boxShadow: '0 60px 120px rgba(0,0,0,0.55)',
          overflow: 'hidden',
          opacity: ramp(frame, 0, 8),
          translate: `0 ${(1 - enter) * 60}px`,
        }}
      >
        <div
          style={{
            position: 'absolute',
            left: 36,
            right: 36,
            top: 30,
            display: 'flex',
            alignItems: 'center',
            gap: 16,
          }}
        >
          <Icon name="list-todo" size={40} color={color.accent} />
          <span
            style={{
              fontFamily: font.sans,
              fontWeight: 700,
              fontSize: 44,
              color: color.ink,
              letterSpacing: '-0.02em',
            }}
          >
            Today
          </span>
          <span
            style={{
              marginLeft: 'auto',
              fontFamily: font.mono,
              fontSize: 24,
              color: color.mutedFg,
            }}
          >
            Mon 17:52
          </span>
        </div>
        <div
          style={{
            position: 'absolute',
            left: 36,
            top: 92,
            fontFamily: font.sans,
            fontSize: 24,
            color: color.mutedFg,
            fontVariantNumeric: 'tabular-nums',
          }}
        >
          {done} done · {toGo} to go
        </div>
        <div
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            top: TODO_HEADER,
            bottom: 0,
            overflow: 'hidden',
            borderTop: `1px solid ${color.border}`,
            maskImage:
              'linear-gradient(180deg, black 0%, black 72%, transparent 100%)',
          }}
        >
          {TASKS.map((task, i) => {
            const at = insertedAt[i]
            if (frame < at) return null
            let y = 0
            for (let j = 0; j < TASKS.length; j++)
              if (insertedAt[j] > at)
                y += ramp(frame, insertedAt[j], insertedAt[j] + 7) * TODO_ROW
            if (y > TODO.height) return null
            const t = ramp(frame, at, at + 7)
            const check = CHECKS.find((c) => c.task === i)
            const ticked = check ? ramp(frame, check.at, check.at + 6) : 0
            return (
              <div
                key={task}
                style={{
                  position: 'absolute',
                  left: 0,
                  right: 0,
                  top: y,
                  height: TODO_ROW,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 20,
                  padding: '0 36px',
                  borderBottom: `1px solid ${color.border}`,
                  background:
                    t < 1
                      ? `rgba(233,111,55,${0.12 * (1 - t)})`
                      : 'transparent',
                  opacity: t,
                }}
              >
                <Icon
                  name={ticked > 0.5 ? 'square-check-big' : 'square'}
                  size={32}
                  color={ticked > 0.5 ? color.accent : '#a1a1aa'}
                />
                <span
                  style={{
                    position: 'relative',
                    fontFamily: font.sans,
                    fontSize: 27,
                    color: ticked > 0.5 ? color.mutedFg : color.ink,
                  }}
                >
                  {task}
                  <span
                    style={{
                      position: 'absolute',
                      left: 0,
                      top: '54%',
                      height: 2.5,
                      width: `${ticked * 100}%`,
                      background: color.mutedFg,
                    }}
                  />
                </span>
                {i >= PRESENT && i % 4 === 1 ? (
                  <span
                    style={{
                      marginLeft: 'auto',
                      padding: '4px 14px',
                      borderRadius: 999,
                      background: 'rgba(220,38,38,0.10)',
                      color: color.red,
                      fontFamily: font.sans,
                      fontWeight: 600,
                      fontSize: 19,
                    }}
                  >
                    Overdue
                  </span>
                ) : null}
              </div>
            )
          })}
        </div>
      </div>

      <div style={{ position: 'absolute', left: 1440, top: 400, width: 420 }}>
        <Kicker start={4}>To go</Kicker>
        <div
          style={{
            marginTop: 4,
            fontFamily: font.mono,
            fontWeight: 500,
            fontSize: 200,
            lineHeight: 1,
            letterSpacing: '-0.06em',
            color: color.accentBright,
            fontVariantNumeric: 'tabular-nums',
            opacity: ramp(frame, 2, 10),
          }}
        >
          {toGo}
        </div>
        <Kicker start={10} style={{ marginTop: 18 }}>
          {done} done
        </Kicker>
      </div>
    </AbsoluteFill>
  )
}
