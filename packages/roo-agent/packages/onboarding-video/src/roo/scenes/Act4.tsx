/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Act 4, the promise and the close, on the opening's charcoal night stage:
 * Roo runs on your computer (chats, memory and files saved on the device;
 * a local model or your own API key), updates come from GitHub and are
 * checked before they install (size and SHA-256, see
 * apps/server/src/lib/updates/asset-download.ts), the wall of agent windows,
 * and the download card pointing at Roo's GitHub releases.
 */

import type { CSSProperties, FC, ReactNode } from 'react'
import { AbsoluteFill, useCurrentFrame } from 'remotion'
import { DarkWindow } from '../components/mocks'
import { MaskLine, Tile } from '../components/night'
import { popIn } from '../components/stage'
import { along, blurIn, easeInOut, pop, ramp } from '../motion'
import { color, font } from '../theme'
import type { BrandId } from '../ui/brandPaths'
import type { IconName } from '../ui/iconNodes'
import { BrandMark, Icon, RooMark } from '../ui/marks'

/* ------------------------------------------------------------------ */
/* Shared night-stage pieces                                           */
/* ------------------------------------------------------------------ */

const WARM_BODY = '#27231f'

/** Headline row plus subline, centred at the top like the opening's. */
const Header: FC<{
  lead: string
  accent: string
  sub: string
  out?: number
}> = ({ lead, accent, sub, out = 0 }) => {
  const frame = useCurrentFrame()
  return (
    <div
      style={{
        position: 'absolute',
        top: 78,
        left: 0,
        right: 0,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        opacity: 1 - out,
      }}
    >
      <div style={{ display: 'flex', gap: 24 }}>
        <MaskLine text={lead} start={2} size={84} />
        <MaskLine
          text={accent}
          start={2 + lead.split(' ').length * 3}
          size={84}
          accent
        />
      </div>
      <div
        style={{
          marginTop: 22,
          fontFamily: font.sans,
          fontSize: 34,
          fontWeight: 500,
          letterSpacing: '-0.01em',
          color: color.onDarkMuted,
          ...blurIn(frame, 18, 14, 8),
        }}
      >
        {sub}
      </div>
    </div>
  )
}

/** Pill on the night stage: warm glass, round icon, label. */
const NightPill: FC<{
  icon?: IconName
  label: string
  size?: number
  lit?: number
  trailing?: ReactNode
  style?: CSSProperties
}> = ({ icon, label, size = 34, lit = 0, trailing, style }) => (
  <Tile
    glow={lit > 0.5}
    style={{
      borderRadius: 999,
      padding: `${size * 0.42}px ${size * 0.95}px ${size * 0.42}px ${icon ? size * 0.42 : size * 0.95}px`,
      gap: size * 0.5,
      borderColor: `rgba(255,124,53,${0.16 + 0.4 * lit})`,
      ...style,
    }}
  >
    {icon ? (
      <div
        style={{
          width: size * 1.45,
          height: size * 1.45,
          borderRadius: size,
          background: color.accent,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          flexShrink: 0,
        }}
      >
        <Icon name={icon} size={size * 0.8} color="#ffffff" strokeWidth={2.2} />
      </div>
    ) : null}
    <span
      style={{
        fontFamily: font.sans,
        fontSize: size,
        fontWeight: 600,
        letterSpacing: '-0.01em',
        color: color.onDark,
        whiteSpace: 'nowrap',
      }}
    >
      {label}
    </span>
    {trailing}
  </Tile>
)

/** Roo's window: orange title bar with white dots over a charcoal body. */
const RooWindow: FC<{
  width: number
  height: number
  children?: ReactNode
  style?: CSSProperties
}> = ({ width, height, children, style }) => (
  <div
    style={{
      width,
      height,
      borderRadius: 26,
      overflow: 'hidden',
      background: WARM_BODY,
      border: '2px solid rgba(255,240,225,0.18)',
      boxShadow: '0 40px 100px rgba(0,0,0,0.5)',
      display: 'flex',
      flexDirection: 'column',
      ...style,
    }}
  >
    <div
      style={{
        height: 46,
        flexShrink: 0,
        background: color.accent,
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        padding: '0 20px',
      }}
    >
      {[0, 1, 2].map((d) => (
        <div
          key={d}
          style={{
            width: 13,
            height: 13,
            borderRadius: 7,
            background: 'rgba(255,255,255,0.75)',
          }}
        />
      ))}
    </div>
    <div style={{ position: 'relative', flex: 1 }}>{children}</div>
  </div>
)

/** The logo moment's double ring, as in the reveal. */
const DoubleRing: FC<{ at: number; size: number; frame: number }> = ({
  at,
  size,
  frame,
}) => (
  <>
    {[0, 1].map((ring) => {
      const t = ramp(frame, at + ring * 6, at + 30 + ring * 6)
      return (
        <div
          key={ring}
          style={{
            position: 'absolute',
            inset: 0,
            borderRadius: size * 0.25,
            border: `${ring === 0 ? 4 : 2}px solid ${color.accent}`,
            scale: String(1 + t * (1.4 + ring * 0.5)),
            opacity: frame >= at ? (1 - t) * (ring === 0 ? 0.6 : 0.35) : 0,
          }}
        />
      )
    })}
  </>
)

/* ------------------------------------------------------------------ */
/* 22. Runs on your computer                                           */
/* ------------------------------------------------------------------ */

const LAPTOP = { x: 250, y: 330, w: 900, h: 540 }

const ON_DEVICE: readonly {
  icon: IconName
  label: string
  x: number
  y: number
}[] = [
  { icon: 'message-square', label: 'Chats', x: 120, y: 90 },
  { icon: 'brain', label: 'Memory', x: 470, y: 60 },
  { icon: 'folder', label: 'Files', x: 300, y: 210 },
]

const MODELS: readonly {
  icon: IconName
  label: string
  brands: readonly BrandId[]
  y: number
  at: number
}[] = [
  { icon: 'laptop', label: 'Local model', brands: ['ollama'], y: 440, at: 132 },
  {
    icon: 'key-round',
    label: 'Your own API key',
    brands: ['openai', 'claude', 'gemini'],
    y: 700,
    at: 152,
  },
]

const MODEL_X = 1270

export const SceneOnDevice: FC = () => {
  const frame = useCurrentFrame()
  const laptopIn = ramp(frame, 8, 30, 0, 1, easeInOut)
  const saved = pop(frame, 96)
  const screenX = LAPTOP.x + LAPTOP.w - 30
  return (
    <AbsoluteFill>
      <Header
        lead="Runs on"
        accent="your computer."
        sub="Your chats, memory and files are saved on this device. Use a local model or your own API key."
      />
      {/* dashed links from the model choices into the laptop */}
      <svg
        aria-hidden="true"
        width={1920}
        height={1080}
        style={{ position: 'absolute', inset: 0 }}
      >
        {MODELS.map((model) => {
          const t = ramp(frame, model.at + 6, model.at + 22, 0, 1, easeInOut)
          const y0 = model.y + 44
          const y1 = LAPTOP.y + LAPTOP.h / 2
          const x = MODEL_X - (MODEL_X - screenX) * t
          return (
            <path
              key={model.label}
              d={`M ${MODEL_X} ${y0} C ${MODEL_X - 80} ${y0}, ${screenX + 80} ${y1}, ${x} ${y0 + (y1 - y0) * t}`}
              fill="none"
              stroke="rgba(255,170,120,0.5)"
              strokeWidth={3}
              strokeDasharray="8 10"
              strokeDashoffset={-frame * 1.5}
              opacity={t}
            />
          )
        })}
      </svg>
      {/* the laptop, with Roo open on it */}
      <div
        style={{
          position: 'absolute',
          left: LAPTOP.x,
          top: LAPTOP.y,
          opacity: laptopIn,
          translate: `0 ${(1 - laptopIn) * 60}px`,
        }}
      >
        <div
          style={{
            width: LAPTOP.w,
            height: LAPTOP.h,
            borderRadius: 30,
            background: '#0c0b0a',
            border: '2px solid rgba(255,240,225,0.18)',
            padding: 22,
            boxSizing: 'border-box',
            boxShadow: '0 40px 120px rgba(0,0,0,0.55)',
          }}
        >
          <RooWindow width={LAPTOP.w - 44} height={LAPTOP.h - 44}>
            {/* the device boundary the data stays inside */}
            <svg
              aria-hidden="true"
              width={LAPTOP.w - 44}
              height={LAPTOP.h - 90}
              style={{ position: 'absolute', inset: 0 }}
            >
              <rect
                x={28}
                y={26}
                width={LAPTOP.w - 100}
                height={LAPTOP.h - 200}
                rx={30}
                fill="rgba(255,124,53,0.05)"
                stroke="rgba(255,170,120,0.45)"
                strokeWidth={2.5}
                strokeDasharray="10 10"
                strokeDashoffset={frame * 0.8}
                opacity={ramp(frame, 48, 60)}
              />
            </svg>
            {ON_DEVICE.map((item, i) => {
              const p = pop(frame, 56 + i * 8, 150)
              return (
                <div
                  key={item.label}
                  style={{
                    position: 'absolute',
                    left: item.x + Math.cos((frame + i * 30) / 24) * 10,
                    top: item.y + Math.sin((frame + i * 19) / 20) * 8,
                    scale: String(p),
                    opacity: p > 0.02 ? 1 : 0,
                  }}
                >
                  <NightPill icon={item.icon} label={item.label} size={30} />
                </div>
              )
            })}
            <div
              style={{
                position: 'absolute',
                left: 0,
                right: 0,
                bottom: 26,
                display: 'flex',
                justifyContent: 'center',
                gap: 14,
                alignItems: 'center',
                fontFamily: font.sans,
                fontSize: 26,
                fontWeight: 600,
                color: color.accentBright,
                scale: String(saved),
                opacity: saved > 0.02 ? 1 : 0,
              }}
            >
              <Icon name="hard-drive" size={28} color={color.accentBright} />
              Saved on this device
            </div>
          </RooWindow>
        </div>
        {/* base */}
        <div
          style={{
            width: LAPTOP.w + 120,
            height: 30,
            marginLeft: -60,
            borderRadius: '6px 6px 22px 22px',
            background: 'linear-gradient(180deg, #3a3530 0%, #1d1b19 100%)',
            boxShadow: '0 30px 60px rgba(0,0,0,0.5)',
            display: 'flex',
            justifyContent: 'center',
          }}
        >
          <div
            style={{
              width: 160,
              height: 10,
              borderRadius: '0 0 10px 10px',
              background: '#14120f',
            }}
          />
        </div>
      </div>
      {/* the model choices */}
      {MODELS.map((model) => {
        const p = pop(frame, model.at, 150)
        return (
          <div
            key={model.label}
            style={{
              position: 'absolute',
              left: MODEL_X,
              top: model.y,
              scale: String(p),
              transformOrigin: 'left center',
              opacity: p > 0.02 ? 1 : 0,
            }}
          >
            <NightPill
              icon={model.icon}
              label={model.label}
              size={36}
              lit={ramp(frame, model.at + 16, model.at + 26)}
              trailing={
                <div style={{ display: 'flex', gap: 12, marginLeft: 6 }}>
                  {model.brands.map((id) => (
                    <BrandMark
                      key={id}
                      id={id}
                      size={34}
                      fill={color.onDarkMuted}
                    />
                  ))}
                </div>
              }
            />
          </div>
        )
      })}
      <div
        style={{
          position: 'absolute',
          left: MODEL_X + 40,
          top: 600,
          fontFamily: font.mono,
          fontSize: 30,
          color: color.onDarkMuted,
          ...blurIn(frame, 146, 10, 6),
        }}
      >
        or
      </div>
    </AbsoluteFill>
  )
}

/* ------------------------------------------------------------------ */
/* 23. Safe updates, straight from GitHub                              */
/* ------------------------------------------------------------------ */

const RELEASE = { x: 110, y: 430, w: 560 }
const CHECK = { x: 960, y: 610 }
const UPDATE = { x: 1250, y: 430, w: 560, h: 400 }

const ASSETS = [
  { os: 'macOS', ext: '.dmg' },
  { os: 'Windows', ext: '.exe' },
] as const

const TICKS = ['Size matches', 'SHA-256 matches'] as const

const Tick: FC<{ label: string; on: number }> = ({ label, on }) => (
  <div
    style={{
      display: 'flex',
      alignItems: 'center',
      gap: 12,
      fontFamily: font.mono,
      fontSize: 24,
      color: color.onDark,
      opacity: on,
      translate: `0 ${(1 - on) * 10}px`,
    }}
  >
    <Icon name="circle-check" size={26} color={color.accentBright} />
    {label}
  </div>
)

export const SceneUpdates: FC = () => {
  const frame = useCurrentFrame()
  const card = popIn(frame, 10, 0.85)
  // the download travels from the release, through the check, into Roo
  const packet = along(frame, [
    { f: 46, x: RELEASE.x + RELEASE.w, y: CHECK.y },
    { f: 70, x: CHECK.x, y: CHECK.y },
    { f: 92, x: CHECK.x, y: CHECK.y },
    { f: 114, x: UPDATE.x, y: CHECK.y },
  ])
  const packetOn = ramp(frame, 44, 50) * (1 - ramp(frame, 112, 118))
  const checked = ramp(frame, 74, 90)
  const windowIn = popIn(frame, 30, 0.85)
  const ready = ramp(frame, 114, 126)
  const press = frame >= 150 && frame < 156 ? 0.94 : 1
  return (
    <AbsoluteFill>
      <Header
        lead="Safe updates,"
        accent="straight from GitHub."
        sub="Every update is checked before it installs."
      />
      {/* the route */}
      <svg
        aria-hidden="true"
        width={1920}
        height={1080}
        style={{ position: 'absolute', inset: 0 }}
      >
        <line
          x1={RELEASE.x + RELEASE.w + 20}
          y1={CHECK.y}
          x2={UPDATE.x - 20}
          y2={CHECK.y}
          stroke="rgba(255,196,160,0.38)"
          strokeWidth={3}
          strokeDasharray="8 10"
          strokeDashoffset={-frame * 1.5}
          opacity={ramp(frame, 34, 46)}
        />
      </svg>
      {/* the GitHub release */}
      <div
        style={{
          position: 'absolute',
          left: RELEASE.x,
          top: RELEASE.y,
          ...card,
        }}
      >
        <Tile
          style={{
            width: RELEASE.w,
            flexDirection: 'column',
            alignItems: 'stretch',
            padding: 34,
            gap: 22,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
            <Icon name="github" size={44} color={color.onDark} />
            <span
              style={{
                fontFamily: font.mono,
                fontSize: 26,
                color: color.onDark,
              }}
            >
              itsramananshul/Roo
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
            <span
              style={{
                fontFamily: font.sans,
                fontSize: 38,
                fontWeight: 700,
                letterSpacing: '-0.02em',
                color: color.onDark,
              }}
            >
              New release
            </span>
            <span
              style={{
                fontFamily: font.sans,
                fontSize: 20,
                fontWeight: 600,
                color: color.accentBright,
                border: `1.5px solid ${color.accentBright}`,
                borderRadius: 999,
                padding: '4px 14px',
              }}
            >
              Latest
            </span>
          </div>
          {ASSETS.map((asset, i) => (
            <div
              key={asset.os}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 14,
                padding: '16px 18px',
                borderRadius: 18,
                background: 'rgba(255,240,225,0.05)',
                border: '1.5px solid rgba(255,240,225,0.10)',
                ...blurIn(frame, 22 + i * 6, 10, 6),
              }}
            >
              <Icon name="download" size={26} color={color.onDarkMuted} />
              <span
                style={{
                  fontFamily: font.sans,
                  fontSize: 26,
                  fontWeight: 600,
                  color: color.onDark,
                }}
              >
                {asset.os}
              </span>
              <span
                style={{
                  fontFamily: font.mono,
                  fontSize: 22,
                  color: color.onDarkMuted,
                }}
              >
                {asset.ext}
              </span>
              <div style={{ flex: 1 }} />
              <span
                style={{
                  fontFamily: font.mono,
                  fontSize: 20,
                  color: color.onDarkMuted,
                }}
              >
                sha256
              </span>
            </div>
          ))}
        </Tile>
      </div>
      {/* the check */}
      <div
        style={{
          position: 'absolute',
          left: CHECK.x - 70,
          top: CHECK.y - 70,
          ...popIn(frame, 36, 0.5),
        }}
      >
        <Tile
          glow={checked > 0.5}
          style={{
            width: 140,
            height: 140,
            borderRadius: 70,
            borderColor: `rgba(255,124,53,${0.2 + 0.4 * checked})`,
          }}
        >
          <Icon
            name="shield-check"
            size={70}
            strokeWidth={1.8}
            color={checked > 0.5 ? color.accentBright : color.onDarkMuted}
          />
        </Tile>
      </div>
      <div
        style={{
          position: 'absolute',
          left: CHECK.x - 120,
          top: CHECK.y + 100,
          display: 'flex',
          flexDirection: 'column',
          gap: 14,
        }}
      >
        {TICKS.map((label, i) => (
          <Tick
            key={label}
            label={label}
            on={ramp(frame, 76 + i * 8, 86 + i * 8)}
          />
        ))}
      </div>
      {/* the download in flight */}
      <div
        style={{
          position: 'absolute',
          left: packet.x - 32,
          top: packet.y - 32,
          width: 64,
          height: 64,
          borderRadius: 32,
          background: color.accent,
          boxShadow: '0 0 30px rgba(255,124,53,0.6)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          opacity: packetOn,
          zIndex: 2,
        }}
      >
        <Icon name="download" size={32} color="#ffffff" strokeWidth={2.4} />
      </div>
      {/* Roo's updates screen */}
      <div
        style={{
          position: 'absolute',
          left: UPDATE.x,
          top: UPDATE.y,
          ...windowIn,
        }}
      >
        <RooWindow width={UPDATE.w} height={UPDATE.h}>
          <div
            style={{
              position: 'absolute',
              inset: 0,
              padding: 36,
              display: 'flex',
              flexDirection: 'column',
              gap: 22,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
              <RooMark size={60} radius={15} />
              <span
                style={{
                  fontFamily: font.sans,
                  fontSize: 36,
                  fontWeight: 700,
                  letterSpacing: '-0.02em',
                  color: color.onDark,
                }}
              >
                Update available
              </span>
            </div>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 12,
                fontFamily: font.sans,
                fontSize: 26,
                color: color.onDark,
                opacity: 0.35 + 0.65 * ready,
              }}
            >
              <Icon
                name={ready > 0.5 ? 'circle-check' : 'loader-circle'}
                size={28}
                color={ready > 0.5 ? color.accentBright : color.onDarkMuted}
              />
              SHA-256 checked after download
            </div>
            <div style={{ flex: 1 }} />
            <div
              style={{
                alignSelf: 'flex-start',
                display: 'flex',
                alignItems: 'center',
                gap: 14,
                padding: '18px 34px',
                borderRadius: 999,
                background: color.accent,
                fontFamily: font.sans,
                fontSize: 28,
                fontWeight: 600,
                color: '#ffffff',
                opacity: 0.3 + 0.7 * ready,
                scale: String(press),
                boxShadow:
                  ready > 0.5
                    ? `0 0 ${30 + Math.sin(frame / 6) * 10}px rgba(255,124,53,0.55)`
                    : undefined,
              }}
            >
              <Icon
                name="rotate-cw"
                size={28}
                color="#ffffff"
                strokeWidth={2.4}
              />
              Install and restart
            </div>
          </div>
        </RooWindow>
      </div>
    </AbsoluteFill>
  )
}

/* ------------------------------------------------------------------ */
/* 24. The wall of agent windows                                       */
/* ------------------------------------------------------------------ */

const AGENT_WINDOWS = [
  { x: 150, y: 120, v: 'list', task: 'Sorting the inbox' },
  { x: 1180, y: 90, v: 'chart', task: 'Comparing prices' },
  { x: 680, y: 300, v: 'board', task: 'Updating tickets' },
  { x: 110, y: 600, v: 'doc', task: 'Filling the form' },
  { x: 1220, y: 560, v: 'list', task: 'Reading the page' },
  { x: 700, y: 700, v: 'board', task: 'Drafting a reply' },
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
          <div key={win.task} style={{ position: 'absolute', left: x, top: y }}>
            <DarkWindow
              width={560}
              height={360}
              variant={win.v}
              outline={lit}
              tone="warm"
              titleBar="roo"
            />
            <div
              style={{
                position: 'absolute',
                left: 250,
                top: 250,
                scale: String(badge),
                transformOrigin: 'left center',
                opacity: badge > 0.02 ? 1 : 0,
                // above every window, not just its own
                zIndex: 1,
              }}
            >
              <Tile
                glow
                style={{
                  borderRadius: 999,
                  padding: '10px 26px 10px 10px',
                  gap: 14,
                  borderColor: 'rgba(255,124,53,0.5)',
                }}
              >
                <RooMark size={48} radius={24} />
                <span
                  style={{
                    fontFamily: font.sans,
                    fontSize: 26,
                    fontWeight: 600,
                    color: color.onDark,
                    whiteSpace: 'nowrap',
                  }}
                >
                  {win.task}
                </span>
              </Tile>
            </div>
          </div>
        )
      })}
    </AbsoluteFill>
  )
}

/* ------------------------------------------------------------------ */
/* 25. Download                                                        */
/* ------------------------------------------------------------------ */

const OUTRO_MARK = 200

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
          gap: 44,
        }}
      >
        <div
          style={{
            position: 'relative',
            width: OUTRO_MARK,
            height: OUTRO_MARK,
            ...popIn(frame, 0, 0.6),
          }}
        >
          <DoubleRing at={8} size={OUTRO_MARK} frame={frame} />
          <RooMark
            size={OUTRO_MARK}
            radius={50}
            shadow="0 0 80px rgba(255,124,53,0.40), 0 30px 60px rgba(0,0,0,0.45)"
          />
        </div>
        <MaskLine text="Roo" start={6} size={170} />
      </div>
      <div
        style={{
          position: 'absolute',
          top: 480,
          display: 'flex',
          gap: 30,
        }}
      >
        <MaskLine text="Download for" start={14} size={104} />
        <MaskLine text="macOS & Windows" start={20} size={104} accent />
      </div>
      <div
        style={{ position: 'absolute', top: 690, ...blurIn(frame, 30, 14, 12) }}
      >
        <Tile style={{ borderRadius: 999, padding: '20px 42px', gap: 20 }}>
          <Icon name="github" size={44} color={color.onDark} />
          <span
            style={{
              fontFamily: font.mono,
              fontSize: 44,
              color: color.onDark,
            }}
          >
            github.com/itsramananshul/Roo
          </span>
        </Tile>
      </div>
      <div
        style={{
          position: 'absolute',
          top: 846,
          fontFamily: font.sans,
          fontSize: 30,
          fontWeight: 500,
          color: color.onDarkMuted,
          ...blurIn(frame, 44, 14, 8),
        }}
      >
        Free and open source · AGPL-3.0
      </div>
      <AbsoluteFill style={{ background: '#0c0b0a', opacity: fade }} />
    </AbsoluteFill>
  )
}
