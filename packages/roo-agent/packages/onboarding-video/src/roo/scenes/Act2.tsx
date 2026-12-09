/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Act 2, the reveal: the logo, the three pillars over the new tab, a typed
 * request, and the agent doing it. Same beats as the launch video with Roo's
 * panda, Roo's new tab and a task Roo's real tools perform (`extract` into
 * `document_xlsx`).
 */

import type { FC } from 'react'
import { AbsoluteFill, useCurrentFrame } from 'remotion'
import {
  AgentPill,
  BrowserWindow,
  Composer,
  FileTile,
  S,
  SidePanel,
  Skeleton,
  ToolBatch,
  type ToolState,
  UserBubble,
} from '../components/mocks'
import { Cursor, popIn } from '../components/stage'
import { along, blurIn, easeInOut, pop, ramp, seeded, typed } from '../motion'
import { color, font } from '../theme'
import { sceneById } from '../timeline'
import { Icon, RooMark } from '../ui/marks'

/* ------------------------------------------------------------------ */

/**
 * The reveal, as in the launch video: a loading tile turns into Roo's logo
 * on the beat and the wordmark slides out beside it. Restyled: a charcoal
 * tile with an orange spinner arc, a double ring on the hit.
 */
export const SceneLogo: FC = () => {
  const frame = useCurrentFrame()
  const reveal = pop(frame, 32, 150)
  const revealed = frame >= 32
  const slide = ramp(frame, 46, 66, 0, 1, easeInOut)
  const letters = 'Roo'.split('')
  const TILE = 240
  return (
    <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center' }}>
      {[0, 1].map((ring) => {
        const t = ramp(frame, 32 + ring * 6, 62 + ring * 6)
        return (
          <div
            key={ring}
            style={{
              position: 'absolute',
              width: TILE,
              height: TILE,
              borderRadius: '50%',
              border: `${ring === 0 ? 4 : 2}px solid ${color.accent}`,
              scale: String(1 + t * (2 + ring * 0.6)),
              opacity: revealed ? (1 - t) * (ring === 0 ? 0.6 : 0.35) : 0,
            }}
          />
        )
      })}
      <div style={{ display: 'flex', alignItems: 'center' }}>
        <div style={{ width: TILE, height: TILE, ...popIn(frame, 0, 0.7) }}>
          {revealed ? (
            <div style={{ scale: String(0.75 + 0.25 * reveal) }}>
              <RooMark
                size={TILE}
                radius={60}
                shadow="0 40px 90px rgba(233,111,55,0.35), 0 0 0 2px rgba(233,111,55,0.15)"
              />
            </div>
          ) : (
            <div
              style={{
                width: TILE,
                height: TILE,
                borderRadius: 60,
                background: color.nightCard,
                boxShadow: '0 40px 90px rgba(24,24,27,0.28)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                scale: String(1 - ramp(frame, 24, 32) * 0.12),
              }}
            >
              <svg
                aria-hidden="true"
                width={96}
                height={96}
                viewBox="0 0 96 96"
                style={{ rotate: `${frame * 14}deg` }}
              >
                <circle
                  cx={48}
                  cy={48}
                  r={36}
                  fill="none"
                  stroke="rgba(255,240,225,0.14)"
                  strokeWidth={9}
                />
                <circle
                  cx={48}
                  cy={48}
                  r={36}
                  fill="none"
                  stroke={color.accentBright}
                  strokeWidth={9}
                  strokeLinecap="round"
                  strokeDasharray={`${Math.PI * 72 * 0.28} ${Math.PI * 72}`}
                />
              </svg>
            </div>
          )}
        </div>
        <div
          style={{
            width: slide * 470,
            overflow: 'hidden',
            display: 'flex',
            paddingLeft: slide * 48,
          }}
        >
          {letters.map((letter, i) => (
            <span
              // biome-ignore lint/suspicious/noArrayIndexKey: wordmark letters
              key={i}
              style={{
                fontFamily: font.sans,
                fontWeight: 700,
                fontSize: 200,
                letterSpacing: '-0.045em',
                color: color.accent,
                lineHeight: 1,
                ...blurIn(frame, 54 + i * 5, 10, 30),
              }}
            >
              {letter}
            </span>
          ))}
        </div>
      </div>
    </AbsoluteFill>
  )
}

/* ------------------------------------------------------------------ */

const PILLARS = ['Open source', 'Agentic', 'Local-first'] as const

export const ScenePillars: FC = () => {
  const frame = useCurrentFrame()
  const clicks = sceneById('pillars')?.cues?.click ?? []
  const rise = ramp(frame, 0, 30, 1, 0, easeInOut)
  const inputPop = pop(frame, 70)
  const button = pop(frame, 104)
  const cursor = along(frame, [
    { f: 88, x: 1500, y: 980 },
    { f: 114, x: 1570, y: 395 },
  ])
  return (
    <AbsoluteFill>
      <div
        style={{
          position: 'absolute',
          top: 70,
          left: 0,
          right: 0,
          display: 'flex',
          justifyContent: 'center',
          alignItems: 'center',
          gap: 34,
          fontFamily: font.serif,
          fontStyle: 'italic',
          fontSize: 96,
        }}
      >
        {PILLARS.map((word, i) => {
          const on = ramp(frame, 8 + i * 22, 20 + i * 22)
          return (
            <span
              key={word}
              style={{ display: 'flex', alignItems: 'center', gap: 34 }}
            >
              <span
                style={{
                  color: on > 0.5 ? color.ink : 'rgba(233,111,55,0.22)',
                  ...blurIn(frame, i * 22, 16),
                  opacity: 0.25 + on * 0.75,
                }}
              >
                {word}
              </span>
              {i < PILLARS.length - 1 ? (
                <span
                  style={{
                    width: 16,
                    height: 16,
                    borderRadius: 8,
                    background: color.accent,
                    opacity: on,
                  }}
                />
              ) : null}
            </span>
          )
        })}
      </div>
      <div
        style={{
          position: 'absolute',
          left: 210,
          top: 280 + rise * 500,
          opacity: 1 - rise,
        }}
      >
        <BrowserWindow width={1500} height={900} url="" rooButtonGlow={button}>
          <div
            style={{
              position: 'absolute',
              inset: 0,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              paddingTop: 120,
              gap: 48,
            }}
          >
            <RooMark size={150} radius={36} />
          </div>
        </BrowserWindow>
      </div>
      {/* the new-tab composer lifting out of the page */}
      <div
        style={{
          position: 'absolute',
          left: 960,
          top: 760 + rise * 500,
          translate: '-50% 0',
          width: 980 + inputPop * 220,
          opacity: 1 - rise,
        }}
      >
        <div
          style={{
            borderRadius: 30,
            background: '#ffffff',
            border: `2px solid ${inputPop > 0.5 ? 'rgba(233,111,55,0.5)' : color.border}`,
            boxShadow: `0 ${10 + inputPop * 30}px ${30 + inputPop * 50}px rgba(233,111,55,${0.1 + inputPop * 0.15})`,
            padding: '34px 40px',
            fontFamily: font.sans,
            fontSize: 38,
            color: '#a1a1aa',
            display: 'flex',
            alignItems: 'center',
            gap: 24,
          }}
        >
          <span style={{ flex: 1 }}>Ask anything or tell Roo what to do…</span>
          <Icon name="mic" size={38} color={color.mutedFg} />
          <div
            style={{
              width: 60,
              height: 60,
              borderRadius: 30,
              background: color.accent,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <Icon name="send" size={30} color="#fff" />
          </div>
        </div>
      </div>
      {/* toolbar button callout, like the original's "AI Agent" */}
      <div
        style={{
          position: 'absolute',
          left: 1450,
          top: 330,
          opacity: ramp(frame, 104, 110),
          scale: String(0.6 + 0.4 * button),
          transformOrigin: '80% 50%',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 18,
            padding: '14px 30px 14px 14px',
            borderRadius: 22,
            background: '#ffffff',
            border: `3px solid ${color.accent}`,
            boxShadow: '0 20px 50px rgba(233,111,55,0.3)',
            fontFamily: font.sans,
            fontSize: 38,
            fontWeight: 500,
            color: color.ink,
            scale: String(
              clicks.some((c) => frame >= c && frame < c + 5) ? 0.95 : 1,
            ),
          }}
        >
          <div
            style={{
              width: 70,
              height: 70,
              borderRadius: 16,
              background: color.muted,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <RooMark size={56} radius={12} />
          </div>
          Ask Roo
        </div>
      </div>
      <Cursor
        x={cursor.x}
        y={cursor.y}
        clicks={clicks}
        opacity={ramp(frame, 88, 94)}
      />
    </AbsoluteFill>
  )
}

/* ------------------------------------------------------------------ */

export const PROMPT_TEXT = 'Put every speaker on this page into a spreadsheet'

export const ScenePrompt: FC = () => {
  const frame = useCurrentFrame()
  const cues = sceneById('prompt')?.cues
  const [typeStart, typeEnd] = cues?.typing?.[0] ?? [8, 74]
  const perFrame = PROMPT_TEXT.length / (typeEnd - typeStart)
  const text = typed(PROMPT_TEXT, frame, typeStart, perFrame)
  const sendAt = cues?.click?.[0] ?? 82
  const pressed = frame >= sendAt && frame < sendAt + 5
  return (
    <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center' }}>
      <div
        style={{
          position: 'absolute',
          top: 230,
          display: 'flex',
          alignItems: 'center',
          gap: 30,
          ...blurIn(frame, 0, 14),
        }}
      >
        <RooMark
          size={120}
          radius={30}
          shadow="0 20px 40px rgba(233,111,55,0.25)"
        />
        <span
          style={{
            fontFamily: font.sans,
            fontWeight: 700,
            fontSize: 110,
            letterSpacing: '-0.04em',
            color: color.accent,
          }}
        >
          Roo
        </span>
      </div>
      <div
        style={{
          position: 'absolute',
          top: 470,
          width: 1640,
          borderRadius: 40,
          background: '#ffffff',
          border: '2px solid rgba(233,111,55,0.5)',
          boxShadow: '0 40px 90px rgba(233,111,55,0.2)',
          padding: '48px 56px',
          display: 'flex',
          alignItems: 'center',
          gap: 30,
          ...popIn(frame, 2, 0.85),
        }}
      >
        <span
          style={{
            flex: 1,
            fontFamily: font.sans,
            fontSize: 58,
            color: text ? color.ink : '#a1a1aa',
            letterSpacing: '-0.01em',
          }}
        >
          {text || 'Ask anything or tell Roo what to do…'}
          <span
            style={{
              display: 'inline-block',
              width: 4,
              height: 60,
              background: color.accent,
              marginLeft: 4,
              translate: '0 8px',
              opacity: Math.floor(frame / 12) % 2 === 0 ? 1 : 0,
            }}
          />
        </span>
        <div
          style={{
            width: 96,
            height: 96,
            borderRadius: 48,
            background: color.accent,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            scale: pressed ? '0.88' : '1',
            boxShadow: pressed ? '0 0 0 14px rgba(233,111,55,0.2)' : undefined,
          }}
        >
          <Icon name="send" size={46} color="#fff" />
        </div>
      </div>
    </AbsoluteFill>
  )
}

/* ------------------------------------------------------------------ */

const SPEAKERS = 12

export const SceneAgentRun: FC = () => {
  const frame = useCurrentFrame()
  const highlighted = Math.floor(ramp(frame, 20, 64, 0, SPEAKERS))
  const step = (start: number, end: number): ToolState =>
    frame < start ? 'pending' : frame < end ? 'running' : 'done'
  const tools = [
    { name: 'Navigate', state: step(0, 6), detail: 'conf.example/speakers' },
    { name: 'Extract', state: step(10, 64), detail: 'records' },
    { name: 'Document xlsx', state: step(64, 86), detail: 'speakers.xlsx' },
  ].filter((_, i) => i === 0 || frame >= [0, 8, 62][i])
  const status =
    frame < 64
      ? 'Extracting data…'
      : frame < 86
        ? 'Writing speakers.xlsx…'
        : 'Done: 48 speakers'
  const agent = along(frame, [
    { f: 10, x: 360, y: 420 },
    { f: 30, x: 760, y: 470 },
    { f: 46, x: 400, y: 690 },
    { f: 64, x: 800, y: 760 },
    { f: 84, x: 1080, y: 800 },
  ])
  return (
    <AbsoluteFill>
      <div style={{ position: 'absolute', left: 70, top: 120 }}>
        <BrowserWindow
          width={1180}
          height={840}
          url="conf.example/speakers"
          tabs={[{ title: 'Speakers · Conf' }]}
        >
          <div style={{ padding: '36px 44px' }}>
            <div
              style={{
                fontFamily: font.sans,
                fontSize: 40,
                fontWeight: 700,
                color: color.ink,
                marginBottom: 26,
              }}
            >
              Speakers
            </div>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(3, 1fr)',
                gap: 22,
              }}
            >
              {Array.from({ length: SPEAKERS }, (_, i) => {
                const on = i < highlighted
                return (
                  <div
                    // biome-ignore lint/suspicious/noArrayIndexKey: generated grid
                    key={i}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 16,
                      padding: 16,
                      borderRadius: 16,
                      border: `2px solid ${on ? color.accent : color.border}`,
                      background: on ? 'rgba(233,111,55,0.06)' : '#fff',
                    }}
                  >
                    <div
                      style={{
                        width: 56,
                        height: 56,
                        borderRadius: 28,
                        background: `hsl(${20 + seeded(i) * 200}, 30%, 82%)`,
                      }}
                    />
                    <div style={{ flex: 1 }}>
                      <Skeleton
                        width={`${60 + seeded(i + 4) * 35}%`}
                        height={14}
                        tone={0.16}
                      />
                      <Skeleton
                        width={`${40 + seeded(i + 9) * 30}%`}
                        height={11}
                        style={{ marginTop: 10 }}
                      />
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        </BrowserWindow>
      </div>
      <div style={{ position: 'absolute', left: 1290, top: 120 }}>
        <SidePanel
          width={570}
          height={840}
          agent={<AgentPill roo name="Roo agent" />}
          composer={<Composer running={frame < 86} />}
        >
          <UserBubble>{PROMPT_TEXT}</UserBubble>
          <ToolBatch tools={tools} />
          {frame >= 88 ? (
            <div
              style={{
                fontFamily: font.sans,
                fontSize: 13 * S,
                lineHeight: 1.5,
                color: color.ink,
                ...blurIn(frame, 88, 10, 8),
              }}
            >
              Saved 48 speakers with name, company and talk to speakers.xlsx.
            </div>
          ) : null}
        </SidePanel>
      </div>
      {/* the launch video's floating status chip */}
      <div
        style={{
          position: 'absolute',
          left: 110,
          top: 860,
          display: 'flex',
          alignItems: 'center',
          gap: 14,
          padding: '12px 24px 12px 12px',
          borderRadius: 18,
          background: '#fff',
          border: '2px solid rgba(233,111,55,0.4)',
          boxShadow: '0 16px 40px rgba(233,111,55,0.25)',
          fontFamily: font.sans,
          fontSize: 30,
          fontWeight: 500,
          color: color.ink2,
          ...popIn(frame, 12, 0.7),
        }}
      >
        <RooMark size={44} radius={10} />
        {status}
      </div>
      {frame < 90 ? (
        <Cursor x={agent.x} y={agent.y} tone="agent" size={50} />
      ) : null}
      {frame >= 88 ? (
        <div
          style={{
            position: 'absolute',
            left: 700,
            top: 520,
            ...popIn(frame, 88, 0.5),
          }}
        >
          <FileTile name="speakers.xlsx" size={1.5} />
        </div>
      ) : null}
    </AbsoluteFill>
  )
}
