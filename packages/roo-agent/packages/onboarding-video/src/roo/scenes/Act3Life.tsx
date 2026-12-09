/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Act 3, part two: playbooks saved from runs, schedules and page watches,
 * memory, hold-to-talk voice, and pop-ups / captcha hand-over. Each mock
 * follows the real screen named in its comment.
 */

import type { FC, ReactNode } from 'react'
import { AbsoluteFill, useCurrentFrame } from 'remotion'
import {
  AssistantText,
  Badge,
  BrowserWindow,
  Card,
  Composer,
  SidePanel,
  Skeleton,
  Switch,
  ToolBatch,
  type ToolState,
  UserBubble,
} from '../components/mocks'
import { Caption, Cursor, popIn } from '../components/stage'
import { along, blurIn, easeInOut, pop, ramp, seeded, typed } from '../motion'
import { color, font } from '../theme'
import { FEATURE_GATES, sceneById } from '../timeline'
import { AppIcon, Icon, RooMark } from '../ui/marks'

const stepState = (frame: number, start: number, end: number): ToolState =>
  frame < start ? 'pending' : frame < end ? 'running' : 'done'

const Text: FC<{
  size?: number
  weight?: number
  tone?: string
  children: ReactNode
  style?: React.CSSProperties
}> = ({ size = 24, weight = 400, tone = color.ink, children, style }) => (
  <div
    style={{
      fontFamily: font.sans,
      fontSize: size,
      fontWeight: weight,
      color: tone,
      ...style,
    }}
  >
    {children}
  </div>
)

/* ------------------------------------------------------------------ */
/* Playbooks: the launch video's Teach Mode, done Roo's way            */
/*   SavePlaybookAction.tsx → playbook-recorder.ts → PlaybooksPage.tsx  */
/* ------------------------------------------------------------------ */

const PLAYBOOK_STEPS = [
  'Open the refund email',
  'Find the payment on stripe.com',
  'Click Refund',
  'Check the new status',
  'Reply to the customer',
]

export const ScenePlaybooks: FC = () => {
  const frame = useCurrentFrame()
  const clickAt = sceneById('playbooks')?.cues?.click?.[0] ?? 24
  const lift = ramp(frame, clickAt + 8, clickAt + 26, 0, 1, easeInOut)
  const toastAt = 100
  const pageIn = 116
  const cursor = along(frame, [
    { f: 0, x: 1250, y: 760 },
    { f: clickAt - 2, x: 1080, y: 560 },
    { f: clickAt + 30, x: 1180, y: 1000 },
  ])
  return (
    <AbsoluteFill>
      {/* the pill: big, clicked, then parks at the top as the title */}
      <div
        style={{
          position: 'absolute',
          left: 960,
          top: 540 + (90 - 540) * lift,
          translate: '-50% -50%',
          scale: String(
            (1.6 - lift * 0.8) *
              (frame >= clickAt && frame < clickAt + 5 ? 0.95 : 1),
          ),
          ...popIn(frame, 0, 0.7),
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 16,
            padding: '14px 32px',
            borderRadius: 999,
            background: 'linear-gradient(180deg, #ffffff, #f4efea)',
            border: `3px solid ${color.accent}`,
            boxShadow: '0 20px 50px rgba(233,111,55,0.30)',
            fontFamily: font.sans,
            fontSize: 40,
            fontWeight: 600,
            color: color.ink,
            whiteSpace: 'nowrap',
          }}
        >
          <Icon name="bookmark-plus" size={40} color={color.ink} />
          Save as playbook
        </div>
      </div>
      <Cursor
        x={cursor.x}
        y={cursor.y}
        clicks={[clickAt]}
        label="You"
        opacity={1 - ramp(frame, clickAt + 24, clickAt + 32)}
      />
      {/* the run it was made from */}
      <div
        style={{
          position: 'absolute',
          left: 460,
          top: 200,
          opacity: ramp(frame, clickAt + 14, clickAt + 26),
          translate: `0 ${(1 - lift) * 80}px`,
        }}
      >
        <BrowserWindow
          width={1320}
          height={760}
          url="dashboard.stripe.com/payments"
          tabs={[
            {
              title: 'Payments',
              icon: <AppIcon id="stripe" size={24} radius={6} />,
            },
            {
              title: 'Inbox',
              icon: <AppIcon id="gmail" size={24} radius={6} />,
            },
          ]}
        >
          <div style={{ padding: '30px 40px' }}>
            <Text size={34} weight={700}>
              Payments
            </Text>
            {Array.from({ length: 7 }, (_, i) => {
              const refunded = i === 2 && frame >= 70
              return (
                <div
                  // biome-ignore lint/suspicious/noArrayIndexKey: generated rows
                  key={i}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 30,
                    padding: '18px 0',
                    borderBottom: `1.5px solid ${color.border}`,
                    marginLeft: 360,
                  }}
                >
                  <Skeleton width={110} tone={0.1} />
                  <Badge
                    tone={
                      refunded ? 'accent' : i % 3 === 1 ? 'accent' : 'green'
                    }
                    style={{ fontSize: 20 }}
                  >
                    {refunded
                      ? 'Refunded'
                      : i % 3 === 1
                        ? 'Partial refund'
                        : 'Succeeded'}
                  </Badge>
                  <Skeleton width={`${20 + seeded(i) * 20}%`} />
                </div>
              )
            })}
          </div>
        </BrowserWindow>
      </div>
      {/* recorded steps, like the original's "Learning..." card */}
      <div
        style={{
          position: 'absolute',
          left: 200,
          top: 480,
          ...popIn(frame, clickAt + 22, 0.8),
        }}
      >
        <Card
          style={{
            width: 620,
            padding: '24px 30px',
            border: `2px solid ${color.accent}`,
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 14,
              marginBottom: 14,
            }}
          >
            <Icon name="book-open" size={30} color={color.mutedFg} />
            <Text size={28} tone={color.mutedFg}>
              {frame < toastAt ? 'Writing steps from this run…' : 'Steps'}
            </Text>
          </div>
          {PLAYBOOK_STEPS.map((step, i) => {
            const at = 46 + i * 11
            const done = frame >= at
            return (
              <div
                key={step}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 16,
                  padding: '9px 0',
                  opacity: frame >= at - 8 ? 1 : 0.25,
                }}
              >
                <div
                  style={{
                    width: 32,
                    height: 32,
                    borderRadius: 16,
                    background: done ? color.accent : '#e4e4e7',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    scale: String(done ? 0.8 + 0.2 * pop(frame, at) : 1),
                  }}
                >
                  <Icon name="check" size={20} color="#fff" strokeWidth={3} />
                </div>
                <Text size={27} tone={done ? color.ink : color.mutedFg}>
                  {step}
                </Text>
              </div>
            )
          })}
        </Card>
      </div>
      {/* toast: SavePlaybookAction's "Saved as playbook" */}
      <div
        style={{
          position: 'absolute',
          left: 220,
          top: 410,
          display: 'flex',
          alignItems: 'center',
          gap: 14,
          padding: '14px 26px',
          borderRadius: 16,
          background: color.accent,
          color: '#fff',
          fontFamily: font.sans,
          fontSize: 30,
          fontWeight: 600,
          boxShadow: '0 20px 40px rgba(233,111,55,0.4)',
          ...popIn(frame, toastAt, 0.6),
        }}
      >
        <Icon name="bookmark-plus" size={30} color="#fff" />
        Saved as playbook
      </div>
      {/* PlaybooksPage row */}
      <div
        style={{
          position: 'absolute',
          left: 860,
          top: 830,
          ...popIn(frame, pageIn, 0.8),
        }}
      >
        <Card
          style={{
            width: 900,
            padding: '22px 28px',
            display: 'flex',
            alignItems: 'center',
            gap: 18,
          }}
        >
          <Icon name="book-open" size={34} color={color.accent} />
          <div style={{ flex: 1 }}>
            <Text size={30} weight={600}>
              Refund a customer
            </Text>
            <div
              style={{
                display: 'flex',
                gap: 12,
                marginTop: 6,
                alignItems: 'center',
              }}
            >
              <Badge tone="outline" style={{ fontSize: 20 }}>
                <Icon name="globe" size={18} color={color.mutedFg} />
                stripe.com
              </Badge>
              <Text size={21} tone={color.mutedFg}>
                Never run
              </Text>
            </div>
          </div>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              padding: '12px 22px',
              borderRadius: 12,
              border: `1.5px solid ${color.border}`,
              fontFamily: font.sans,
              fontSize: 24,
              fontWeight: 500,
            }}
          >
            <Icon name="play" size={22} color={color.ink} />
            Run
          </div>
          <Icon name="pencil" size={26} color={color.mutedFg} />
          <Icon name="trash-2" size={26} color={color.mutedFg} />
        </Card>
      </div>
    </AbsoluteFill>
  )
}

/* ------------------------------------------------------------------ */
/* Schedules + watches: ScheduledTasks page, WatchesPanel              */
/* ------------------------------------------------------------------ */

export const SceneSchedules: FC = () => {
  const frame = useCurrentFrame()
  const chimeAt = sceneById('schedules')?.cues?.chime?.[0] ?? 74
  const notify = pop(frame, chimeAt, 160)
  return (
    <AbsoluteFill>
      <Caption
        parts={[
          { text: 'On a' },
          { text: 'schedule.', accent: true },
          { text: 'On' },
          { text: 'watch.', accent: true },
        ]}
        sub="Scheduled tasks retry when they fail. Watches tell you when a page changes."
      />
      {/* task card */}
      <div
        style={{
          position: 'absolute',
          left: 120,
          top: 320,
          ...popIn(frame, 6, 0.9),
        }}
      >
        <Card style={{ width: 860, padding: '28px 32px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
            <Switch on />
            <Text size={32} weight={600} style={{ flex: 1 }}>
              Morning briefing
            </Text>
            <Text size={22} tone={color.mutedFg}>
              Test · Edit
            </Text>
          </div>
          <Text size={24} tone={color.ink2} style={{ marginTop: 14 }}>
            "Summarise my inbox and today's calendar"
          </Text>
          <Text size={22} tone={color.mutedFg} style={{ marginTop: 10 }}>
            Daily at 08:00 • Anthropic • Retries if it fails: 3
          </Text>
          <div
            style={{
              marginTop: 22,
              paddingTop: 18,
              borderTop: `1.5px solid ${color.border}`,
            }}
          >
            <Text size={22} weight={500} tone={color.mutedFg}>
              Run History (2)
            </Text>
            {[
              {
                at: 20,
                label: 'Today 08:00 · attempt 1',
                status: 'Failed',
                tone: 'red' as const,
              },
              {
                at: 40,
                label: 'Today 08:01 · attempt 2',
                status: 'Retrying…',
                tone: 'accent' as const,
              },
            ].map((run, i) => {
              const done = i === 1 && frame >= 60
              return (
                <div
                  key={run.label}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 14,
                    marginTop: 14,
                    ...popIn(frame, run.at, 0.85),
                  }}
                >
                  <Text size={24} style={{ flex: 1 }}>
                    {run.label}
                  </Text>
                  <Badge
                    tone={done ? 'green' : run.tone}
                    style={{ fontSize: 21 }}
                  >
                    {done ? 'Completed' : run.status}
                  </Badge>
                </div>
              )
            })}
          </div>
        </Card>
      </div>
      {/* watch card */}
      <div
        style={{
          position: 'absolute',
          left: 1040,
          top: 360,
          ...popIn(frame, 14, 0.9),
        }}
      >
        <Card style={{ width: 760, padding: '28px 32px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
            <Switch on />
            <Text size={30} weight={600} style={{ flex: 1 }}>
              Pricing page
            </Text>
            <Icon
              name="refresh-cw"
              size={26}
              color={color.mutedFg}
              spin={frame >= 50 && frame < 70 ? (frame - 50) * 18 : 0}
            />
          </div>
          <Text size={22} tone={color.mutedFg} style={{ marginTop: 10 }}>
            acme.example/pricing
          </Text>
          <Text size={22} tone={color.mutedFg} style={{ marginTop: 8 }}>
            Every 30 minutes • Checked {frame >= 70 ? 'just now' : '29 min ago'}
            {frame >= 70 ? ' • Changed just now' : ''}
          </Text>
          <div
            style={{
              marginTop: 18,
              padding: '14px 18px',
              borderRadius: 12,
              background: color.muted,
              fontFamily: font.mono,
              fontSize: 21,
              lineHeight: 1.5,
              opacity: ramp(frame, 70, 80),
            }}
          >
            <div style={{ color: color.red }}>- Pro: $20 / month</div>
            <div style={{ color: color.emerald }}>+ Pro: $24 / month</div>
          </div>
        </Card>
      </div>
      {/* the notification */}
      <div
        style={{
          position: 'absolute',
          right: 60,
          top: 260 + (1 - notify) * -40,
          opacity: ramp(frame, chimeAt, chimeAt + 6),
          width: 620,
          borderRadius: 24,
          background: 'rgba(255,255,255,0.96)',
          border: `1.5px solid ${color.border}`,
          boxShadow: '0 30px 70px rgba(24,24,27,0.2)',
          padding: '20px 24px',
          display: 'flex',
          gap: 18,
          alignItems: 'center',
        }}
      >
        <RooMark size={64} radius={16} />
        <div>
          <Text size={25} weight={600}>
            Page changed: Pricing page
          </Text>
          <Text size={21} tone={color.mutedFg}>
            acme.example/pricing
          </Text>
        </div>
      </div>
    </AbsoluteFill>
  )
}

/* ------------------------------------------------------------------ */
/* Memory: MemoryPage + credential-guard                                */
/* ------------------------------------------------------------------ */

const NOTES = [
  {
    kind: 'Site rule',
    text: 'Open pull requests in the Files tab first',
    site: 'github.com',
    by: 'Added by you',
  },
  {
    kind: 'Person',
    text: 'Maya Chen is my design lead',
    by: 'Learned from a chat',
  },
  {
    kind: 'Project',
    text: 'Q3 launch ships 14 October; Sam owns it',
    by: 'Learned from a chat',
  },
  { kind: 'Preference', text: 'Keep email replies short', by: 'Added by you' },
]

export const SceneMemory: FC = () => {
  const frame = useCurrentFrame()
  const [typeStart, typeEnd] = sceneById('memory')?.cues?.typing?.[0] ?? [
    50, 72,
  ]
  const secret = 'Bank password: Tr0ub4dor&3'
  const draft = typed(
    secret,
    frame,
    typeStart,
    secret.length / (typeEnd - typeStart),
  )
  const refused = frame >= typeEnd + 6
  const shake = refused
    ? Math.sin((frame - typeEnd - 6) * 1.6) *
      10 *
      (1 - ramp(frame, typeEnd + 6, typeEnd + 18))
    : 0
  return (
    <AbsoluteFill>
      <Caption
        parts={[
          { text: 'Remembers what matters.' },
          { text: 'Never your passwords.', accent: true },
        ]}
        sub="Site rules, people and projects, kept on this device."
      />
      <div
        style={{
          position: 'absolute',
          left: 960 - 600,
          top: 300,
          ...popIn(frame, 4, 0.92),
        }}
      >
        <Card style={{ width: 1200, padding: '26px 30px' }}>
          {/* Add a note */}
          <div
            style={{
              display: 'flex',
              gap: 14,
              alignItems: 'center',
              translate: `${shake}px 0`,
            }}
          >
            <div
              style={{
                flex: 1,
                height: 64,
                borderRadius: 14,
                border: `2px solid ${refused ? color.red : frame >= typeStart ? 'rgba(233,111,55,0.6)' : color.border}`,
                display: 'flex',
                alignItems: 'center',
                padding: '0 20px',
                fontFamily: font.sans,
                fontSize: 26,
                color: draft ? color.ink : '#a1a1aa',
              }}
            >
              {draft || 'e.g. Maya Chen is my design lead'}
            </div>
            <div
              style={{
                height: 64,
                borderRadius: 14,
                border: `1.5px solid ${color.border}`,
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                padding: '0 18px',
                fontFamily: font.sans,
                fontSize: 24,
              }}
            >
              Fact <Icon name="chevron-down" size={22} color={color.mutedFg} />
            </div>
            <div
              style={{
                height: 64,
                borderRadius: 14,
                background: color.ink,
                color: '#fff',
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                padding: '0 22px',
                fontFamily: font.sans,
                fontSize: 24,
                fontWeight: 500,
              }}
            >
              <Icon name="plus" size={24} color="#fff" /> Add
            </div>
          </div>
          <div
            style={{
              height: refused ? 50 : 0,
              overflow: 'hidden',
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              fontFamily: font.sans,
              fontSize: 23,
              color: color.red,
              ...blurIn(frame, typeEnd + 6, 8, 6),
            }}
          >
            <Icon name="circle-alert" size={24} color={color.red} />
            This looks like a password or secret. Memory never stores secrets;
            remove it and try again.
          </div>
          {/* note list */}
          <div
            style={{
              marginTop: 18,
              borderRadius: 16,
              border: `1.5px solid ${color.border}`,
            }}
          >
            {NOTES.map((note, i) => (
              <div
                key={note.text}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 16,
                  padding: '18px 22px',
                  borderTop:
                    i === 0 ? undefined : `1.5px solid ${color.border}`,
                  ...blurIn(frame, 10 + i * 8, 12, 10),
                }}
              >
                <Badge style={{ fontSize: 20 }}>{note.kind}</Badge>
                <div style={{ flex: 1 }}>
                  <Text size={26}>{note.text}</Text>
                  <Text size={20} tone={color.mutedFg}>
                    {note.by}
                  </Text>
                </div>
                {note.site ? (
                  <Badge tone="outline" style={{ fontSize: 20 }}>
                    <Icon name="globe" size={18} color={color.mutedFg} />
                    {note.site}
                  </Badge>
                ) : null}
                <Icon name="pin" size={24} color={color.mutedFg} />
                <Icon name="pencil" size={24} color={color.mutedFg} />
                <Icon name="trash-2" size={24} color={color.mutedFg} />
              </div>
            ))}
          </div>
        </Card>
      </div>
    </AbsoluteFill>
  )
}

/* ------------------------------------------------------------------ */
/* Voice: VoiceInputButton + usePushToTalk status pill                 */
/* ------------------------------------------------------------------ */

export const SceneVoice: FC = () => {
  const frame = useCurrentFrame()
  const holdStart = 10
  const release = 62
  const holding = frame >= holdStart && frame < release
  const transcribing = frame >= release && frame < release + 14
  const said = 'Draft a reply to Maya saying Friday works'
  const text = frame >= release + 14 ? typed(said, frame, release + 14, 4) : ''
  const seconds = Math.min(3, Math.floor((frame - holdStart) / 30))
  return (
    <AbsoluteFill>
      <Caption
        parts={[{ text: 'Hold to' }, { text: 'talk.', accent: true }]}
        sub={
          FEATURE_GATES.onDeviceVoice
            ? 'Hold Right Option, speak, let go. On a Mac it transcribes on-device.'
            : 'Hold Right Option, speak, let go. Roo types it in.'
        }
      />
      {/* the key */}
      <div
        style={{
          position: 'absolute',
          left: 180,
          top: 470,
          width: 250,
          height: 250,
          borderRadius: 40,
          background: 'linear-gradient(180deg, #ffffff, #f1efec)',
          border: `2px solid ${holding ? color.accent : color.border}`,
          boxShadow: holding
            ? '0 6px 0 #d8d4ce, 0 10px 30px rgba(233,111,55,0.25)'
            : '0 16px 0 #d8d4ce, 0 30px 50px rgba(24,24,27,0.12)',
          translate: `0 ${holding ? 10 : 0}px`,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'flex-end',
          justifyContent: 'space-between',
          padding: 30,
          fontFamily: font.sans,
          color: color.ink2,
          ...popIn(frame, 0, 0.8),
        }}
      >
        <span style={{ fontSize: 80, lineHeight: 1 }}>⌥</span>
        <span style={{ fontSize: 34 }}>option</span>
      </div>
      <div
        style={{
          position: 'absolute',
          left: 540,
          top: 340,
          scale: '1.2',
          transformOrigin: '0 0',
        }}
      >
        {/* status pill above the composer */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 14,
            width: 'fit-content',
            margin: '0 0 20px 30px',
            padding: '12px 24px',
            borderRadius: 999,
            background: '#ffffff',
            border: `1.5px solid ${color.border}`,
            boxShadow: '0 14px 30px rgba(24,24,27,0.1)',
            fontFamily: font.sans,
            fontSize: 28,
            color: color.ink2,
            opacity: holding || transcribing ? 1 : 0,
          }}
        >
          {holding ? (
            <>
              <span
                style={{
                  width: 16,
                  height: 16,
                  borderRadius: 8,
                  background: color.red,
                  boxShadow: `0 0 0 ${4 + (frame % 20) / 3}px rgba(220,38,38,${0.3 - (frame % 20) / 70})`,
                }}
              />
              <span style={{ fontVariantNumeric: 'tabular-nums' }}>
                0:0{seconds}
              </span>
              Listening… release ⌥ to stop
            </>
          ) : (
            <>
              <Icon
                name="loader-circle"
                size={28}
                color={color.accent}
                spin={frame * 12}
              />
              Transcribing…
            </>
          )}
        </div>
        <div
          style={{
            width: 1050,
            borderRadius: 24,
            background: '#ffffff',
            boxShadow: '0 30px 70px rgba(233,111,55,0.16)',
            ...popIn(frame, 2, 0.9),
          }}
        >
          <Composer
            text={text}
            caret={frame >= release + 14}
            micActive={holding ? 1 : 0}
          />
        </div>
        {/* waveform */}
        <div
          style={{
            display: 'flex',
            gap: 8,
            alignItems: 'center',
            height: 120,
            marginTop: 30,
            marginLeft: 30,
            opacity: holding ? 1 : 0,
          }}
        >
          {Array.from({ length: 36 }, (_, i) => {
            const h =
              14 +
              Math.abs(
                Math.sin(frame / 3 + i * 0.7) * Math.cos(frame / 7 + i),
              ) *
                90 *
                (0.4 + seeded(i) * 0.6)
            return (
              <div
                // biome-ignore lint/suspicious/noArrayIndexKey: generated bars
                key={i}
                style={{
                  width: 10,
                  height: h,
                  borderRadius: 5,
                  background: color.accent,
                  opacity: 0.35 + seeded(i + 3) * 0.6,
                }}
              />
            )
          })}
        </div>
      </div>
    </AbsoluteFill>
  )
}

/* ------------------------------------------------------------------ */
/* Pop-ups, permissions, captcha hand-over (dialog, site_permissions,  */
/* challenge.ts) and the paired phone (RemotePage.tsx)                 */
/* ------------------------------------------------------------------ */

export const ScenePopups: FC = () => {
  const frame = useCurrentFrame()
  const chimeAt = sceneById('popups')?.cues?.chime?.[0] ?? 84
  const dialogGone = ramp(frame, 28, 34)
  const permGone = ramp(frame, 54, 60)
  const captcha = frame >= 62
  const agent = along(frame, [
    { f: 0, x: 900, y: 760 },
    { f: 24, x: 812, y: 640 },
    { f: 40, x: 520, y: 430 },
    { f: 50, x: 520, y: 400 },
    { f: 62, x: 640, y: 700 },
  ])
  const tools = [
    {
      name: 'Dialog',
      state: stepState(frame, 14, 30),
      detail: '"Leave site?" accepted',
    },
    ...(frame >= 36
      ? [
          {
            name: 'Site permissions',
            state: stepState(frame, 36, 56),
            detail: 'location: block',
          },
        ]
      : []),
    ...(frame >= 62
      ? [
          {
            name: 'Snapshot',
            state: 'done' as ToolState,
            detail: 'reCAPTCHA found',
          },
        ]
      : []),
  ]
  return (
    <AbsoluteFill>
      <Caption
        parts={[
          { text: 'Clears the pop-ups.' },
          { text: 'Hands you the captcha.', accent: true },
        ]}
        sub="Dialogs and permission prompts handled. When only a human will do, it asks you."
      />
      <div style={{ position: 'absolute', left: 60, top: 290 }}>
        <BrowserWindow
          width={940}
          height={740}
          url="tickets.example/checkout"
          tabs={[{ title: 'Checkout' }]}
        >
          <div
            style={{
              padding: 40,
              display: 'flex',
              flexDirection: 'column',
              gap: 22,
            }}
          >
            <Skeleton width="40%" height={26} tone={0.14} />
            <Skeleton width="80%" />
            <Skeleton width="70%" />
            <Skeleton width="76%" />
            {captcha ? (
              <div
                style={{
                  marginTop: 30,
                  width: 470,
                  padding: '22px 24px',
                  borderRadius: 8,
                  border: '2px solid #d4d4d8',
                  background: '#fafafa',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 20,
                  boxShadow: `0 0 0 ${6 * pop(frame, 62)}px rgba(233,111,55,0.35)`,
                  ...popIn(frame, 62, 0.8),
                }}
              >
                <div
                  style={{
                    width: 40,
                    height: 40,
                    borderRadius: 4,
                    border: '2.5px solid #a1a1aa',
                    background: '#fff',
                  }}
                />
                <Text size={26}>I'm not a robot</Text>
                <div style={{ flex: 1 }} />
                <Icon name="shield" size={40} color="#a1a1aa" />
              </div>
            ) : null}
          </div>
          {/* JS dialog */}
          <div
            style={{
              position: 'absolute',
              left: 180,
              top: 140,
              width: 620,
              borderRadius: 18,
              background: '#fff',
              boxShadow: '0 30px 70px rgba(24,24,27,0.25)',
              padding: '26px 30px',
              opacity: ramp(frame, 4, 10) * (1 - dialogGone),
              scale: String(0.94 + 0.06 * pop(frame, 4)),
            }}
          >
            <Text size={30} weight={600}>
              Leave site?
            </Text>
            <Text size={23} tone={color.mutedFg} style={{ marginTop: 10 }}>
              Changes you made may not be saved.
            </Text>
            <div
              style={{
                display: 'flex',
                justifyContent: 'flex-end',
                gap: 14,
                marginTop: 24,
              }}
            >
              <div
                style={{
                  padding: '10px 22px',
                  borderRadius: 999,
                  border: `1.5px solid ${color.border}`,
                  fontFamily: font.sans,
                  fontSize: 22,
                }}
              >
                Cancel
              </div>
              <div
                style={{
                  padding: '10px 26px',
                  borderRadius: 999,
                  background: '#2563eb',
                  color: '#fff',
                  fontFamily: font.sans,
                  fontSize: 22,
                  scale: frame >= 24 && frame < 29 ? '0.94' : '1',
                }}
              >
                Leave
              </div>
            </div>
          </div>
          {/* permission bubble under the address bar */}
          <div
            style={{
              position: 'absolute',
              left: 30,
              top: 8,
              width: 560,
              borderRadius: 16,
              background: '#fff',
              border: `1.5px solid ${color.border}`,
              boxShadow: '0 20px 50px rgba(24,24,27,0.2)',
              padding: '22px 26px',
              opacity: ramp(frame, 34, 40) * (1 - permGone),
            }}
          >
            <Text size={23} weight={600}>
              tickets.example wants to
            </Text>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 12,
                marginTop: 12,
              }}
            >
              <Icon name="map-pin" size={24} color={color.ink2} />
              <Text size={23}>Know your location</Text>
            </div>
            <div
              style={{
                display: 'flex',
                justifyContent: 'flex-end',
                gap: 12,
                marginTop: 18,
              }}
            >
              {['Allow while visiting', 'Never allow'].map((b, i) => (
                <div
                  key={b}
                  style={{
                    padding: '9px 18px',
                    borderRadius: 999,
                    border: `1.5px solid ${color.border}`,
                    fontFamily: font.sans,
                    fontSize: 20,
                    color: '#2563eb',
                    scale: i === 1 && frame >= 48 && frame < 53 ? '0.94' : '1',
                  }}
                >
                  {b}
                </div>
              ))}
            </div>
          </div>
        </BrowserWindow>
      </div>
      {frame < 64 ? (
        <Cursor
          x={agent.x}
          y={agent.y}
          tone="agent"
          size={50}
          clicks={[24, 48]}
        />
      ) : null}
      <div style={{ position: 'absolute', left: 1030, top: 290 }}>
        <SidePanel width={560} height={740}>
          <UserBubble>Buy two tickets for Saturday's show</UserBubble>
          <ToolBatch tools={tools} />
          {frame >= 66 ? (
            <div style={blurIn(frame, 66, 10, 8)}>
              <div
                style={{
                  borderRadius: 14,
                  border: '1.5px solid rgba(233,111,55,0.4)',
                  background: 'rgba(233,111,55,0.06)',
                  padding: '14px 18px',
                  display: 'flex',
                  gap: 12,
                  alignItems: 'flex-start',
                }}
              >
                <Icon name="hand" size={28} color={color.accent} />
                <AssistantText style={{ marginBottom: 0 }}>
                  There's a captcha here. I don't solve those: tick the box,
                  then tell me to carry on.
                </AssistantText>
              </div>
            </div>
          ) : null}
        </SidePanel>
      </div>
      {/* the paired phone */}
      <div
        style={{
          position: 'absolute',
          left: 1630,
          top: 430,
          width: 260,
          height: 480,
          borderRadius: 44,
          background: '#18181b',
          padding: 12,
          boxShadow: '0 30px 70px rgba(24,24,27,0.35)',
          rotate: '4deg',
          ...popIn(frame, chimeAt - 6, 0.6),
        }}
      >
        <div
          style={{
            width: '100%',
            height: '100%',
            borderRadius: 34,
            background: '#fff',
            overflow: 'hidden',
            padding: '30px 16px',
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              marginBottom: 14,
            }}
          >
            <RooMark size={30} radius={8} />
            <Text size={16} weight={600}>
              Phone control
            </Text>
          </div>
          <div
            style={{
              borderRadius: 10,
              background: color.muted,
              height: 150,
              padding: 10,
              marginBottom: 12,
            }}
          >
            <Skeleton width="60%" height={9} tone={0.14} />
            <div
              style={{
                marginTop: 14,
                width: 150,
                height: 30,
                borderRadius: 4,
                border: '1.5px solid #d4d4d8',
                background: '#fafafa',
                boxShadow: '0 0 0 3px rgba(233,111,55,0.35)',
              }}
            />
          </div>
          <div
            style={{
              borderRadius: 12,
              border: '1.5px solid rgba(233,111,55,0.4)',
              background: 'rgba(233,111,55,0.06)',
              padding: 10,
            }}
          >
            <Text size={15}>
              There's a captcha here. Tick the box, then tell me to carry on.
            </Text>
          </div>
        </div>
      </div>
      <div
        style={{
          position: 'absolute',
          left: 1600,
          top: 925,
          width: 300,
          textAlign: 'center',
          fontFamily: font.serif,
          fontStyle: 'italic',
          fontSize: 30,
          color: color.ink2,
          ...blurIn(frame, chimeAt + 4, 12, 8),
        }}
      >
        {FEATURE_GATES.phoneTakeover
          ? 'Take over from your phone'
          : 'Follow along on your phone'}
      </div>
    </AbsoluteFill>
  )
}

/* ------------------------------------------------------------------ */
/* Recall (only rendered when FEATURE_GATES.recall is true)             */
/* ------------------------------------------------------------------ */

export const SceneRecall: FC = () => {
  const frame = useCurrentFrame()
  const clickAt = sceneById('recall')?.cues?.click?.[0] ?? 18
  const on = frame >= clickAt
  const cursor = along(frame, [
    { f: 0, x: 900, y: 900 },
    { f: clickAt - 2, x: 812, y: 560 },
    { f: clickAt + 24, x: 900, y: 1000 },
  ])
  const ask = 34
  return (
    <AbsoluteFill>
      <Caption
        parts={[
          { text: 'Finds that page' },
          { text: 'you saw last week.', accent: true },
        ]}
        sub="Opt-in browsing memory: off until you turn it on, and it stays on this device."
      />
      {/* BrowsingMemoryCard.tsx */}
      <div
        style={{
          position: 'absolute',
          left: 110,
          top: 330,
          ...popIn(frame, 2, 0.9),
        }}
      >
        <Card style={{ width: 760, padding: '28px 32px' }}>
          <Text size={30} weight={600}>
            Browsing memory
          </Text>
          <Text
            size={21}
            tone={color.mutedFg}
            style={{ marginTop: 8, lineHeight: 1.45 }}
          >
            Remember the text of pages you visit in Roo so you and the assistant
            can find them again. Off until you turn it on. Pages with password
            or payment fields are never saved.
          </Text>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 18,
              marginTop: 26,
              paddingTop: 22,
              borderTop: `1.5px solid ${color.border}`,
            }}
          >
            <div style={{ flex: 1 }}>
              <Text size={24} weight={500}>
                Remember pages I visit
              </Text>
              <Text size={20} tone={color.mutedFg}>
                {on ? '1,284 pages remembered' : '0 pages remembered'}
              </Text>
            </div>
            <Switch on={on} />
          </div>
        </Card>
      </div>
      <Cursor
        x={cursor.x}
        y={cursor.y}
        clicks={[clickAt]}
        opacity={
          ramp(frame, 0, 6) * (1 - ramp(frame, clickAt + 16, clickAt + 24))
        }
      />
      <div style={{ position: 'absolute', left: 960, top: 290 }}>
        <SidePanel width={850} height={740}>
          {frame >= ask ? (
            <div style={blurIn(frame, ask, 10, 10)}>
              <UserBubble>
                That article about heat pumps I read last week?
              </UserBubble>
            </div>
          ) : null}
          {frame >= ask + 8 ? (
            <ToolBatch
              tools={[
                {
                  name: 'Recall',
                  state: stepState(frame, ask + 8, ask + 30),
                  detail: 'heat pumps',
                },
              ]}
            />
          ) : null}
          {frame >= ask + 32 ? (
            <AssistantText>
              {typed(
                'Found it: "Heat pumps, explained", which you read on Tuesday. Want a summary?',
                frame,
                ask + 32,
                3,
              )}
            </AssistantText>
          ) : null}
        </SidePanel>
      </div>
    </AbsoluteFill>
  )
}
