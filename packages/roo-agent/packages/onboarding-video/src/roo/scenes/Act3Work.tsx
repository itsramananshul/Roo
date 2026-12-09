/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Act 3, part one: one chat for asking and doing, any agent or model,
 * reading any document, producing real files, and steering mid-run.
 * Each mock follows the real component named in its comment.
 */

import type { FC, ReactNode } from 'react'
import { AbsoluteFill, useCurrentFrame } from 'remotion'
import {
  AgentPill,
  AssistantText,
  Badge,
  Card,
  Composer,
  FileRow,
  FileTile,
  fileKind,
  S,
  SidePanel,
  ToolBatch,
  type ToolState,
  UserBubble,
} from '../components/mocks'
import { Caption, Cursor, popIn } from '../components/stage'
import { along, blurIn, easeInOut, pop, ramp, seeded, typed } from '../motion'
import { color, font } from '../theme'
import { FEATURE_GATES, sceneById } from '../timeline'
import type { BrandId } from '../ui/brandPaths'
import { BrandMark, Icon } from '../ui/marks'

const stepState = (frame: number, start: number, end: number): ToolState =>
  frame < start ? 'pending' : frame < end ? 'running' : 'done'

/* ------------------------------------------------------------------ */
/* One chat: ChatEmptyState → answer → tool run, same thread           */
/* ------------------------------------------------------------------ */

export const SceneOneChat: FC = () => {
  const frame = useCurrentFrame()
  const [typeStart, typeEnd] = sceneById('oneChat')?.cues?.typing?.[0] ?? [
    66, 90,
  ]
  const second = 'Now start a return for my last order'
  const draft = typed(
    second,
    frame,
    typeStart,
    second.length / (typeEnd - typeStart),
  )
  const sent = frame >= typeEnd + 4
  const scroll = ramp(frame, typeEnd + 6, typeEnd + 22, 0, 1, easeInOut)
  const answer =
    'Within 30 days with the receipt. Sale items can be exchanged, not refunded.'
  return (
    <AbsoluteFill>
      <Caption
        parts={[
          { text: 'One chat.' },
          { text: 'Ask, or delegate.', accent: true },
        ]}
        sub="No modes to switch: the same thread answers and acts."
      />
      <div style={{ position: 'absolute', left: 960 - 380, top: 290 }}>
        <SidePanel
          width={760}
          height={760}
          composer={
            <Composer
              text={sent ? '' : draft}
              caret={!sent && frame >= typeStart}
              focus={frame >= typeStart && !sent}
              running={sent && frame < 132}
            />
          }
        >
          <div style={{ translate: `0 ${-scroll * 150}px` }}>
            <div style={blurIn(frame, 8, 10, 10)}>
              <UserBubble>What's the refund policy on this page?</UserBubble>
            </div>
            {frame >= 22 ? (
              <AssistantText>{typed(answer, frame, 22, 2.4)}</AssistantText>
            ) : null}
            {sent ? (
              <>
                <div style={blurIn(frame, typeEnd + 4, 10, 10)}>
                  <UserBubble>{second}</UserBubble>
                </div>
                <div style={blurIn(frame, typeEnd + 10, 10, 10)}>
                  <ToolBatch
                    tools={[
                      {
                        name: 'Navigate',
                        state: stepState(frame, typeEnd + 10, typeEnd + 16),
                        detail: 'Orders',
                      },
                      {
                        name: 'Act',
                        state: stepState(frame, typeEnd + 16, typeEnd + 26),
                        detail: 'click "Start a return"',
                      },
                      {
                        name: 'Act',
                        state: stepState(frame, typeEnd + 26, 140),
                        detail: 'fill the return form',
                      },
                    ]}
                  />
                </div>
              </>
            ) : null}
          </div>
        </SidePanel>
      </div>
      {/* side labels: same thread, two jobs */}
      <SideTag text="asks" at={30} x={430} y={470} />
      <SideTag text="does" at={typeEnd + 14} x={1390} y={720} />
    </AbsoluteFill>
  )
}

const SideTag: FC<{ text: string; at: number; x: number; y: number }> = ({
  text,
  at,
  x,
  y,
}) => {
  const frame = useCurrentFrame()
  return (
    <div
      style={{
        position: 'absolute',
        left: x,
        top: y,
        padding: '6px 26px 10px',
        borderRadius: 999,
        background: `linear-gradient(180deg, ${color.accentBright}, ${color.accent})`,
        color: '#2a160c',
        fontFamily: font.serif,
        fontStyle: 'italic',
        fontSize: 44,
        boxShadow: '0 12px 30px rgba(233,111,55,0.35)',
        ...popIn(frame, at, 0.5),
      }}
    >
      {text}
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Any agent: ChatProviderSelector + ScanRefreshButton                  */
/* ------------------------------------------------------------------ */

const API_ROWS: readonly { brand: BrandId | 'roo'; name: string }[] = [
  { brand: 'claude', name: 'Anthropic' },
  { brand: 'openai', name: 'OpenAI' },
  { brand: 'gemini', name: 'Google Gemini' },
  { brand: 'ollama', name: 'Ollama (local)' },
]

const CLI_ROWS: readonly { brand: BrandId; name: string; sub: string }[] = [
  { brand: 'claude', name: 'Claude Code', sub: 'Claude Code · Agent default' },
  { brand: 'codex', name: 'Codex', sub: 'Codex · Agent default' },
  { brand: 'opencode', name: 'OpenCode', sub: 'OpenCode · Agent default' },
]

const ProviderRow: FC<{
  brand: BrandId
  name: string
  sub?: string
  selected?: boolean
  flash?: number
}> = ({ brand, name, sub, selected, flash = 0 }) => (
  <div
    style={{
      display: 'flex',
      alignItems: 'center',
      gap: 14,
      padding: '8px 14px',
      borderRadius: 12,
      background: selected
        ? 'rgba(233,111,55,0.10)'
        : flash > 0
          ? `rgba(233,111,55,${0.16 * flash})`
          : 'transparent',
    }}
  >
    <BrandMark id={brand} size={30} />
    <div style={{ flex: 1 }}>
      <div style={{ fontFamily: font.sans, fontSize: 29, color: color.ink }}>
        {name}
      </div>
      {sub ? (
        <div
          style={{ fontFamily: font.sans, fontSize: 23, color: color.mutedFg }}
        >
          {sub}
        </div>
      ) : null}
    </div>
    {selected ? <Icon name="check" size={24} color={color.accent} /> : null}
  </div>
)

const GroupHeading: FC<{ children: ReactNode }> = ({ children }) => (
  <div
    style={{
      fontFamily: font.sans,
      fontSize: 21,
      fontWeight: 500,
      color: color.mutedFg,
      padding: '14px 14px 6px',
    }}
  >
    {children}
  </div>
)

export const SceneAnyAgent: FC = () => {
  const frame = useCurrentFrame()
  const [openAt, scanAt] = sceneById('anyAgent')?.cues?.click ?? [16, 66]
  const open = pop(frame, openAt + 2, 200)
  const scanning = frame >= scanAt && frame < scanAt + 34
  const found = frame >= scanAt + 34
  const newRow = pop(frame, scanAt + 34)
  const cursor = along(frame, [
    { f: 0, x: 1100, y: 900 },
    { f: openAt - 2, x: 560, y: 330 },
    { f: openAt + 20, x: 620, y: 520 },
    { f: scanAt - 4, x: 820, y: 1000 },
    { f: scanAt + 40, x: 1250, y: 860 },
  ])
  const scanLabel = !scanning
    ? 'Scan & refresh'
    : frame < scanAt + 22
      ? 'Scanning for agents…'
      : 'Refreshing models…'
  return (
    <AbsoluteFill>
      <Caption
        parts={[{ text: 'Any agent.' }, { text: 'Any model.', accent: true }]}
        sub="Claude Code, Codex, OpenCode, or your own API keys and local models."
      />
      <div style={{ position: 'absolute', left: 200, top: 280 }}>
        <SidePanel
          width={760}
          height={780}
          agent={
            <AgentPill
              roo
              name="Roo agent"
              highlight={frame >= openAt ? 1 : 0}
            />
          }
        ></SidePanel>
      </div>
      {/* popover (w-56 in the app, scaled) */}
      <div
        style={{
          position: 'absolute',
          left: 220,
          top: 362,
          width: 640,
          borderRadius: 18,
          background: '#ffffff',
          border: `1.5px solid ${color.border}`,
          boxShadow: '0 30px 80px rgba(24,24,27,0.18)',
          padding: 8,
          opacity: ramp(frame, openAt + 2, openAt + 8),
          scale: String(0.8 * (0.92 + 0.08 * open)),
          transformOrigin: '0% 0%',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            padding: '10px 14px',
            borderBottom: `1.5px solid ${color.border}`,
            fontFamily: font.sans,
            fontSize: 24,
            color: '#a1a1aa',
          }}
        >
          <Icon name="search" size={24} color={color.mutedFg} />
          Search providers or agents...
        </div>
        <GroupHeading>Roo agent + your LLM</GroupHeading>
        {API_ROWS.map((row, i) => (
          <ProviderRow
            key={row.name}
            brand={row.brand as BrandId}
            name={row.name}
            selected={i === 0}
          />
        ))}
        <GroupHeading>3p agents</GroupHeading>
        {CLI_ROWS.map((row) => (
          <ProviderRow key={row.name} {...row} />
        ))}
        {found ? (
          <div
            style={{
              height: newRow * 78,
              overflow: 'hidden',
              opacity: newRow,
            }}
          >
            <ProviderRow
              brand="gemini"
              name="Gemini CLI"
              sub="Gemini CLI · Agent default"
              flash={1 - ramp(frame, scanAt + 44, scanAt + 70)}
            />
          </div>
        ) : null}
        <div
          style={{
            borderTop: `1.5px solid ${color.border}`,
            marginTop: 6,
            paddingTop: 6,
          }}
        >
          <MenuAction
            icon={<Icon name="plus" size={24} color={color.mutedFg} />}
          >
            Add Provider
          </MenuAction>
          <MenuAction
            active={scanning}
            icon={
              <Icon
                name="refresh-cw"
                size={24}
                color={scanning ? color.accent : color.mutedFg}
                spin={scanning ? (frame - scanAt) * 14 : 0}
              />
            }
          >
            {scanLabel}
          </MenuAction>
        </div>
      </div>
      {/* the agents it can find */}
      <div
        style={{
          position: 'absolute',
          left: 1100,
          top: 360,
          width: 560,
          display: 'flex',
          flexDirection: 'column',
          gap: 18,
        }}
      >
        <div
          style={{
            fontFamily: font.serif,
            fontStyle: 'italic',
            fontSize: 44,
            color: color.ink,
            ...blurIn(frame, scanAt + 8, 12),
          }}
        >
          Scan finds what you installed
        </div>
        {(
          [
            ['claude', 'Claude Code'],
            ['codex', 'Codex'],
            ['opencode', 'OpenCode'],
            ['gemini', 'Gemini CLI'],
          ] as const
        ).map(([brand, name], i) => (
          <div
            key={name}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 18,
              padding: '14px 22px',
              borderRadius: 18,
              background: '#fff',
              border: `1.5px solid ${color.border}`,
              boxShadow: '0 12px 30px rgba(24,24,27,0.06)',
              fontFamily: font.sans,
              fontSize: 30,
              fontWeight: 500,
              color: color.ink,
              ...popIn(frame, scanAt + 14 + i * 5, 0.7),
            }}
          >
            <BrandMark id={brand} size={36} />
            {name}
            <div style={{ flex: 1 }} />
            <Icon name="circle-check" size={28} color="#22c55e" />
          </div>
        ))}
      </div>
      <Cursor
        x={cursor.x}
        y={cursor.y}
        clicks={[openAt, scanAt]}
        opacity={1 - ramp(frame, scanAt + 30, scanAt + 40)}
      />
    </AbsoluteFill>
  )
}

const MenuAction: FC<{
  icon: ReactNode
  children: ReactNode
  active?: boolean
}> = ({ icon, children, active }) => (
  <div
    style={{
      display: 'flex',
      alignItems: 'center',
      gap: 14,
      padding: '10px 14px',
      borderRadius: 10,
      fontFamily: font.sans,
      fontSize: 24,
      color: active ? color.accent : color.mutedFg,
      background: active ? 'rgba(233,111,55,0.08)' : undefined,
    }}
  >
    {icon}
    {children}
  </div>
)

/* ------------------------------------------------------------------ */
/* Reads anything: attachments + document_read (OCR on scans)          */
/* ------------------------------------------------------------------ */

const DOCS = [
  'contract.pdf',
  'budget.xlsx',
  'pitch.pptx',
  'notes.docx',
  'receipt-scan.jpg',
  'screenshot.png',
] as const

export const SceneReadsAnything: FC = () => {
  const frame = useCurrentFrame()
  const scan = ramp(frame, 10, 56, 0, 1, easeInOut)
  const landed = DOCS.filter((_, i) => frame >= 30 + i * 6 + 14).length
  const reading = frame >= 70
  return (
    <AbsoluteFill>
      <Caption
        parts={[{ text: 'Reads' }, { text: 'anything.', accent: true }]}
        sub="PDFs, Word, Excel, PowerPoint, scanned pages (OCR) and screenshots."
      />
      {/* the scanned page */}
      <div
        style={{
          position: 'absolute',
          left: 170,
          top: 330,
          width: 470,
          height: 640,
          borderRadius: 10,
          background: '#f3efe6',
          boxShadow: '0 30px 70px rgba(24,24,27,0.16)',
          rotate: '-3deg',
          padding: 40,
          overflow: 'hidden',
          ...popIn(frame, 2, 0.85),
        }}
      >
        <div
          style={{
            fontFamily: font.mono,
            fontSize: 26,
            color: '#3f3a33',
            fontWeight: 500,
            marginBottom: 18,
          }}
        >
          RECEIPT
        </div>
        {Array.from({ length: 11 }, (_, i) => {
          const crisp = scan * 640 > 80 + i * 46
          return (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: generated lines
              key={i}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                fontFamily: font.mono,
                fontSize: 21,
                color: crisp ? '#18181b' : '#8d877c',
                filter: crisp ? undefined : 'blur(1.6px)',
                marginBottom: 20,
              }}
            >
              <span>
                {
                  [
                    'Coffee beans',
                    'Oat milk',
                    'Filters',
                    'Mugs ×2',
                    'Grinder',
                    'Scale',
                    'Kettle',
                    'Tote',
                    'Tax',
                    'Tip',
                    'Total',
                  ][i]
                }
              </span>
              <span>
                {
                  [
                    '14.50',
                    '3.20',
                    '6.00',
                    '24.00',
                    '189.00',
                    '39.90',
                    '74.00',
                    '12.00',
                    '28.30',
                    '9.00',
                    '400.90',
                  ][i]
                }
              </span>
            </div>
          )
        })}
        <div
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            top: scan * 640 - 6,
            height: 6,
            background: color.accent,
            boxShadow: '0 0 30px 10px rgba(233,111,55,0.45)',
            opacity: scan > 0 && scan < 1 ? 1 : 0,
          }}
        />
      </div>
      <div
        style={{
          position: 'absolute',
          left: 520,
          top: 320,
          ...popIn(frame, 50, 0.5),
        }}
      >
        <Badge tone="accent" style={{ fontSize: 26 }}>
          <Icon name="scan-line" size={26} color={color.accent} />
          OCR
        </Badge>
      </div>
      {/* files flying into the composer */}
      {DOCS.map((name, i) => {
        const start = 30 + i * 6
        const t = ramp(frame, start, start + 16, 0, 1, easeInOut)
        if (frame < start || t >= 1) return null
        const fromX = 120 + seeded(i) * 300
        const fromY = 300 + i * 110
        const toX = 900 + (i % 3) * 230
        const toY = 860 + Math.floor(i / 3) * 70
        return (
          <div
            key={name}
            style={{
              position: 'absolute',
              left: fromX + (toX - fromX) * t,
              top: fromY + (toY - fromY) * t - Math.sin(t * Math.PI) * 120,
              scale: String(1 - t * 0.4),
              opacity: 1 - t * 0.3,
            }}
          >
            <FileTile name={name} />
          </div>
        )
      })}
      <div style={{ position: 'absolute', left: 860, top: 290 }}>
        <SidePanel
          width={900}
          height={760}
          composer={
            <Composer
              extra={
                <div
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: 10,
                    marginBottom: 12,
                  }}
                >
                  {DOCS.slice(0, landed).map((name) => {
                    const kind = fileKind(name)
                    return (
                      <div
                        key={name}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 8,
                          padding: '6px 14px 6px 8px',
                          borderRadius: 12,
                          border: `1.5px solid ${color.border}`,
                          background: color.muted,
                          fontFamily: font.sans,
                          fontSize: 21,
                          color: color.ink2,
                        }}
                      >
                        <Icon name={kind.icon} size={22} color={kind.tint} />
                        {name}
                      </div>
                    )
                  })}
                </div>
              }
              text={frame >= 56 && !reading ? 'What do these add up to?' : ''}
            />
          }
        >
          {reading ? (
            <>
              <UserBubble>What do these add up to?</UserBubble>
              <ToolBatch
                tools={[
                  {
                    name: 'Document read',
                    state: stepState(frame, 72, 80),
                    detail: 'contract.pdf',
                  },
                  {
                    name: 'Document read',
                    state: stepState(frame, 76, 86),
                    detail: 'budget.xlsx, pitch.pptx',
                  },
                  {
                    name: 'Document read',
                    state: stepState(frame, 80, 92),
                    detail: 'receipt-scan.jpg (OCR)',
                  },
                ]}
              />
              {frame >= 94 ? (
                <AssistantText>
                  {typed(
                    'The receipt totals $400.90, which fits the $450 equipment line in budget.xlsx.',
                    frame,
                    94,
                    3,
                  )}
                </AssistantText>
              ) : null}
            </>
          ) : null}
        </SidePanel>
      </div>
    </AbsoluteFill>
  )
}

/* ------------------------------------------------------------------ */
/* Real work: FilesShelfButton sheet                                    */
/* ------------------------------------------------------------------ */

interface WorkItem {
  did: string
  /** Output file it leaves in the Files shelf, if any. */
  file?: string
  meta?: string
}

export const SceneRealWork: FC = () => {
  const frame = useCurrentFrame()
  const items: WorkItem[] = [
    {
      did: 'Pulled a table into Excel',
      file: 'pricing-table.xlsx',
      meta: '18 KB · just now',
    },
    {
      did: 'Wrote a Word brief',
      file: 'q3-brief.docx',
      meta: '31 KB · just now',
    },
    {
      did: 'Built a slide deck',
      file: 'board-update.pptx',
      meta: '1.2 MB · 1 min ago',
    },
    {
      did: 'Made a PDF report',
      file: 'competitors.pdf',
      meta: '212 KB · 2 min ago',
    },
    {
      did: 'Filled in a PDF form',
      file: 'w9-filled.pdf',
      meta: '96 KB · 3 min ago',
    },
  ]
  if (FEATURE_GATES.siteCrawl)
    items.push({
      did: 'Crawled a whole site into a sheet',
      file: 'all-products.xlsx',
      meta: '64 KB · 5 min ago',
    })
  if (FEATURE_GATES.formFromCv)
    items.push({ did: 'Filled a web form from my CV' })
  const rowGap = items.length > 5 ? 96 : 112
  return (
    <AbsoluteFill>
      <Caption
        parts={[{ text: 'Does the' }, { text: 'real work.', accent: true }]}
        sub="Spreadsheets, documents, decks and PDFs, saved where you can open them."
      />
      <div
        style={{
          position: 'absolute',
          left: 150,
          top: items.length > 5 ? 350 : 400,
          display: 'flex',
          flexDirection: 'column',
          gap: rowGap - 48,
        }}
      >
        {items.map((item, i) => (
          <div
            key={item.did}
            style={{
              height: 48,
              display: 'flex',
              alignItems: 'center',
              gap: 18,
              fontFamily: font.sans,
              fontSize: 38,
              fontWeight: 500,
              color: color.ink,
              ...blurIn(frame, 14 + i * 12, 12, 12),
            }}
          >
            <Icon name="circle-check" size={40} color={color.accent} />
            {item.did}
          </div>
        ))}
      </div>
      <div
        style={{
          position: 'absolute',
          left: 1000,
          top: 280,
          scale: items.length > 5 ? '0.9' : '1',
          transformOrigin: '50% 0%',
        }}
      >
        <Card style={{ width: 780, padding: '26px 26px 30px' }}>
          <div
            style={{
              fontFamily: font.sans,
              fontSize: 32,
              fontWeight: 600,
              color: color.ink,
            }}
          >
            Files
          </div>
          <div
            style={{
              fontFamily: font.sans,
              fontSize: 22,
              color: color.mutedFg,
              marginTop: 4,
            }}
          >
            Documents the agent created and files it downloaded.
          </div>
          <div
            style={{
              display: 'flex',
              gap: 6,
              marginTop: 20,
              marginBottom: 18,
              padding: 5,
              borderRadius: 12,
              background: color.muted,
              width: 'fit-content',
            }}
          >
            {['All', 'Created', 'Downloaded'].map((tab, i) => (
              <div
                key={tab}
                style={{
                  padding: '8px 20px',
                  borderRadius: 9,
                  background: i === 0 ? '#fff' : undefined,
                  boxShadow: i === 0 ? '0 1px 3px rgba(0,0,0,0.08)' : undefined,
                  fontFamily: font.sans,
                  fontSize: 21,
                  fontWeight: 500,
                  color: i === 0 ? color.ink : color.mutedFg,
                }}
              >
                {tab}
              </div>
            ))}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {items.map((item, i) =>
              item.file ? (
                <div key={item.file} style={popIn(frame, 18 + i * 12, 0.85)}>
                  <FileRow name={item.file} meta={item.meta ?? ''} />
                </div>
              ) : null,
            )}
          </div>
        </Card>
      </div>
    </AbsoluteFill>
  )
}

/* ------------------------------------------------------------------ */
/* Steer: GoalBanner + SteerQueueChips over a running turn             */
/* ------------------------------------------------------------------ */

export const SceneSteer: FC = () => {
  const frame = useCurrentFrame()
  const cues = sceneById('steer')?.cues
  const [typeStart, typeEnd] = cues?.typing?.[0] ?? [34, 58]
  const sendAt = cues?.click?.[0] ?? 62
  const steerText = 'Only places with outdoor seating'
  const draft = typed(
    steerText,
    frame,
    typeStart,
    steerText.length / (typeEnd - typeStart),
  )
  const queued = frame >= sendAt
  const read = frame >= sendAt + 26
  const chipGone = ramp(frame, sendAt + 44, sendAt + 52)
  const cursor = along(frame, [
    { f: typeEnd - 10, x: 1500, y: 1000 },
    { f: sendAt - 2, x: 1322, y: 975 },
    { f: sendAt + 30, x: 1500, y: 1060 },
  ])
  return (
    <AbsoluteFill>
      <Caption
        parts={[
          { text: 'Steer it' },
          { text: 'while it works.', accent: true },
        ]}
        sub="Give it a goal, then add a thought mid-run. No need to stop it."
      />
      <div style={{ position: 'absolute', left: 960 - 420, top: 280 }}>
        <SidePanel
          width={840}
          height={780}
          agent={<AgentPill roo name="Roo agent" />}
          above={
            <div
              style={{
                padding: `0 ${10 * S}px`,
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
              }}
            >
              {/* GoalBanner.tsx */}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 12,
                  borderRadius: 14,
                  border: '1.5px solid rgba(233,111,55,0.3)',
                  background: 'rgba(233,111,55,0.05)',
                  padding: '12px 16px',
                  fontFamily: font.sans,
                  fontSize: 22,
                  color: color.ink,
                  ...popIn(frame, 4, 0.9),
                }}
              >
                <Icon name="target" size={24} color={color.accent} />
                <span style={{ flex: 1 }}>
                  <b style={{ fontWeight: 500 }}>Goal:</b> Book a table for 6
                  near the office, Friday 7pm
                </span>
                <span style={{ color: color.mutedFg }}>working</span>
                <Icon name="x" size={22} color={color.mutedFg} />
              </div>
              {/* SteerQueueChips.tsx */}
              {queued && chipGone < 1 ? (
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                    opacity: 1 - chipGone,
                    ...popIn(frame, sendAt, 0.8),
                  }}
                >
                  <span
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      fontFamily: font.sans,
                      fontSize: 19,
                      color: color.mutedFg,
                    }}
                  >
                    <Icon name="clock" size={19} color={color.mutedFg} />
                    Sent to the agent while it works
                  </span>
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 10,
                      width: 'fit-content',
                      borderRadius: 999,
                      background: 'rgba(245,244,242,0.9)',
                      border: `1.5px solid ${color.border}`,
                      padding: '6px 10px 6px 16px',
                      fontFamily: font.sans,
                      fontSize: 20,
                      color: color.ink,
                    }}
                  >
                    {read ? (
                      <Icon name="check" size={20} color={color.emerald} />
                    ) : (
                      <Icon
                        name="loader-circle"
                        size={20}
                        color={color.mutedFg}
                        spin={frame * 12}
                      />
                    )}
                    {steerText}
                    <Icon name="pencil" size={18} color={color.mutedFg} />
                    <Icon name="x" size={18} color={color.mutedFg} />
                  </div>
                </div>
              ) : null}
            </div>
          }
          composer={
            <Composer
              text={queued ? '' : draft}
              caret={!queued && frame >= typeStart}
              focus={frame >= typeStart && !queued}
              running
            />
          }
        >
          <UserBubble>
            /goal Book a table for 6 near the office, Friday 7pm
          </UserBubble>
          <ToolBatch
            tools={[
              { name: 'Navigate', state: 'done', detail: 'tables.example' },
              {
                name: 'Extract',
                state: stepState(frame, 0, 30),
                detail: '14 restaurants',
              },
              {
                name: 'Act',
                state: stepState(frame, 30, read ? sendAt + 30 : 999),
                detail: 'open "Luca, 0.3 mi"',
              },
              ...(read
                ? [
                    {
                      name: 'Extract',
                      state: stepState(frame, sendAt + 30, sendAt + 58),
                      detail: 'filter: outdoor seating',
                    },
                  ]
                : []),
            ]}
          />
          {frame >= sendAt + 60 ? (
            <AssistantText>
              {typed(
                'Got it: outdoor seating only. Three places fit; Luca has a 7pm table for 6.',
                frame,
                sendAt + 60,
                3,
              )}
            </AssistantText>
          ) : null}
        </SidePanel>
      </div>
      <Cursor
        x={cursor.x}
        y={cursor.y}
        clicks={[sendAt]}
        opacity={
          ramp(frame, typeEnd - 10, typeEnd - 4) *
          (1 - ramp(frame, sendAt + 20, sendAt + 28))
        }
      />
    </AbsoluteFill>
  )
}
