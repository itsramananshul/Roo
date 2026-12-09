/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Mock product UI, drawn after the real components in apps/app at about
 * 1.7x their size so they stay legible in a 1080p video:
 *   SidePanel / header      screens/sidepanel/index/ChatHeader.tsx
 *   Composer + footer row   ChatInput.tsx, ChatFooter.tsx, ChatAccessModeToggle.tsx
 *   ToolBatch               screens/sidepanel/index/ToolBatch.tsx
 *   FileRow                 screens/sidepanel/files/FilesShelfButton.tsx
 * Labels are the app's own strings.
 */

import type { CSSProperties, FC, ReactNode } from 'react'
import { useCurrentFrame } from 'remotion'
import { color, font } from '../theme'
import type { BrandId } from '../ui/brandPaths'
import type { IconName } from '../ui/iconNodes'
import { BrandMark, Icon, RooMark } from '../ui/marks'

export const S = 1.7 // mock scale relative to the real UI

/* ------------------------------------------------------------------ */
/* Browser window (the launch video's orange-framed browser)           */
/* ------------------------------------------------------------------ */

export const BrowserWindow: FC<{
  width: number
  height: number
  tabs?: readonly { title: string; icon?: ReactNode }[]
  url?: string
  children?: ReactNode
  style?: CSSProperties
  toolbarExtra?: ReactNode
  rooButtonGlow?: number
}> = ({
  width,
  height,
  tabs = [],
  url = '',
  children,
  style,
  toolbarExtra,
  rooButtonGlow = 0,
}) => (
  <div
    style={{
      width,
      height,
      borderRadius: 22,
      background: '#ffffff',
      boxShadow:
        '0 40px 90px rgba(233,111,55,0.20), 0 12px 30px rgba(24,24,27,0.10)',
      overflow: 'hidden',
      display: 'flex',
      flexDirection: 'column',
      ...style,
    }}
  >
    <div
      style={{
        height: 64,
        background: color.accent,
        display: 'flex',
        alignItems: 'flex-end',
        padding: '0 22px',
        gap: 12,
        flexShrink: 0,
      }}
    >
      <div style={{ display: 'flex', gap: 12, alignSelf: 'center' }}>
        {[0, 1, 2].map((i) => (
          <div
            key={i}
            style={{
              width: 16,
              height: 16,
              borderRadius: 8,
              background: 'rgba(255,255,255,0.75)',
            }}
          />
        ))}
      </div>
      {tabs.map((tab, i) => (
        <div
          // biome-ignore lint/suspicious/noArrayIndexKey: static tabs
          key={i}
          style={{
            marginLeft: i === 0 ? 14 : 0,
            height: 46,
            minWidth: 220,
            borderRadius: '14px 14px 0 0',
            background: i === 0 ? '#ffffff' : 'rgba(255,255,255,0.22)',
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            padding: '0 16px',
            fontFamily: font.sans,
            fontSize: 20,
            fontWeight: 500,
            color: i === 0 ? color.ink2 : 'rgba(255,255,255,0.92)',
          }}
        >
          {tab.icon}
          <span>{tab.title}</span>
        </div>
      ))}
    </div>
    <div
      style={{
        height: 68,
        display: 'flex',
        alignItems: 'center',
        gap: 18,
        padding: '0 22px',
        borderBottom: `1px solid ${color.border}`,
        flexShrink: 0,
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
          fontFamily: font.sans,
          fontSize: 20,
          color: color.mutedFg,
        }}
      >
        <Icon name="search" size={20} color={color.mutedFg} />
        {url}
      </div>
      {toolbarExtra}
      <div
        style={{
          width: 44,
          height: 44,
          borderRadius: 12,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background:
            rooButtonGlow > 0
              ? `rgba(233,111,55,${0.16 * rooButtonGlow})`
              : 'transparent',
        }}
      >
        <RooMark size={34} radius={9} />
      </div>
      <Icon name="ellipsis" size={24} color={color.ink2} />
    </div>
    <div style={{ flex: 1, position: 'relative', overflow: 'hidden' }}>
      {children}
    </div>
  </div>
)

/* ------------------------------------------------------------------ */
/* Dark skeleton window (Act 1's tab and window clutter, Act 4's wall) */
/* ------------------------------------------------------------------ */

export const DarkWindow: FC<{
  width: number
  height: number
  favicons?: readonly ReactNode[]
  variant?: 'board' | 'list' | 'chart' | 'doc'
  style?: CSSProperties
  outline?: number
  /** `warm` for the charcoal night stage; `slate` is the original look. */
  tone?: 'slate' | 'warm'
  /** `roo`: Roo's orange title bar with white dots instead of a tab strip. */
  titleBar?: 'tabs' | 'roo'
}> = ({
  width,
  height,
  favicons = [],
  variant = 'board',
  style,
  outline = 0,
  tone = 'slate',
  titleBar = 'tabs',
}) => {
  const roo = titleBar === 'roo'
  const bar = (w: number | string, o = 0.12, h = 10): CSSProperties => ({
    width: w,
    height: h,
    borderRadius: h / 2,
    background: `rgba(255,255,255,${o})`,
  })
  return (
    <div
      style={{
        width,
        height,
        borderRadius: 18,
        background: tone === 'warm' ? '#27231f' : '#2b3442',
        border: `1.5px solid ${outline > 0 ? `rgba(233,111,55,${0.7 * outline})` : 'rgba(255,255,255,0.10)'}`,
        boxShadow: `0 30px 70px rgba(0,0,0,0.45)${outline > 0 ? `, 0 0 40px rgba(233,111,55,${0.25 * outline})` : ''}`,
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
        ...style,
      }}
    >
      <div
        style={{
          height: roo ? 46 : 52,
          background: roo
            ? color.accent
            : tone === 'warm'
              ? '#322d28'
              : '#323c4b',
          display: 'flex',
          alignItems: 'center',
          gap: 14,
          padding: '0 18px',
          flexShrink: 0,
          overflow: 'hidden',
        }}
      >
        {(roo ? [] : favicons).map((fav, i) => (
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: static favicons
            key={i}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              opacity: 0.85,
            }}
          >
            {fav}
            <Icon name="x" size={14} color="rgba(255,255,255,0.35)" />
          </div>
        ))}
        {roo ? null : <div style={{ flex: 1 }} />}
        {[0, 1, 2].map((i) => (
          <div
            key={i}
            style={{
              width: 12,
              height: 12,
              borderRadius: 6,
              background: roo
                ? 'rgba(255,255,255,0.75)'
                : 'rgba(255,255,255,0.2)',
              flexShrink: 0,
            }}
          />
        ))}
      </div>
      <div
        style={{
          flex: 1,
          padding: 22,
          display: 'flex',
          gap: 18,
        }}
      >
        <div
          style={{
            width: '16%',
            display: 'flex',
            flexDirection: 'column',
            gap: 14,
          }}
        >
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <div key={i} style={bar('100%', 0.1, 9)} />
          ))}
        </div>
        {variant === 'board'
          ? ['#8f9bb0', '#6fa3c8', '#7fb38f', '#c77f95'].map((c) => (
              <div
                key={c}
                style={{
                  flex: 1,
                  borderRadius: 12,
                  background: 'rgba(255,255,255,0.06)',
                  padding: 12,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 12,
                }}
              >
                <div style={{ ...bar('70%', 1, 10), background: c }} />
                {[0, 1, 2].map((i) => (
                  <div
                    key={i}
                    style={{
                      height: '22%',
                      borderRadius: 10,
                      background: 'rgba(255,255,255,0.07)',
                    }}
                  />
                ))}
              </div>
            ))
          : null}
        {variant === 'list' ? (
          <div
            style={{
              flex: 1,
              display: 'flex',
              flexDirection: 'column',
              gap: 18,
            }}
          >
            {[0, 1, 2, 3, 4, 5, 6].map((i) => (
              <div
                key={i}
                style={{ display: 'flex', gap: 14, alignItems: 'center' }}
              >
                <div
                  style={{
                    width: 30,
                    height: 30,
                    borderRadius: 15,
                    background: 'rgba(255,255,255,0.12)',
                  }}
                />
                <div style={bar(`${50 + ((i * 17) % 40)}%`, 0.12)} />
              </div>
            ))}
          </div>
        ) : null}
        {variant === 'chart' ? (
          <div
            style={{
              flex: 1,
              display: 'flex',
              gap: 22,
              alignItems: 'flex-start',
            }}
          >
            <div
              style={{
                width: 120,
                height: 120,
                borderRadius: 60,
                background:
                  'conic-gradient(#c0563a 0 30%, rgba(255,255,255,0.14) 30% 100%)',
              }}
            />
            <div
              style={{
                flex: 1,
                display: 'flex',
                flexDirection: 'column',
                gap: 14,
              }}
            >
              {[0, 1, 2, 3].map((i) => (
                <div key={i} style={bar(`${40 + i * 12}%`, 0.12)} />
              ))}
            </div>
          </div>
        ) : null}
        {variant === 'doc' ? (
          <div
            style={{
              flex: 1,
              margin: '0 8%',
              borderRadius: 8,
              background: 'rgba(255,255,255,0.08)',
              padding: 26,
              display: 'flex',
              flexDirection: 'column',
              gap: 14,
            }}
          >
            {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => (
              <div key={i} style={bar(`${70 + ((i * 13) % 30)}%`, 0.12, 8)} />
            ))}
          </div>
        ) : null}
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Roo side panel                                                      */
/* ------------------------------------------------------------------ */

const pillStyle: CSSProperties = {
  height: 6 * 4 * S,
  borderRadius: 8 * S,
  border: `1.5px solid ${color.border}`,
  padding: `0 ${6 * S}px`,
  display: 'flex',
  alignItems: 'center',
  gap: 6 * S,
  fontFamily: font.sans,
  fontSize: 11 * S,
  fontWeight: 500,
  color: color.ink,
  background: '#ffffff',
}

export const AgentPill: FC<{
  brand?: BrandId
  name: string
  roo?: boolean
  highlight?: number
}> = ({ brand, name, roo, highlight = 0 }) => (
  <div
    style={{
      ...pillStyle,
      borderColor: highlight > 0 ? color.accent : color.border,
      boxShadow:
        highlight > 0
          ? `0 0 0 ${4 * highlight}px rgba(233,111,55,0.18)`
          : undefined,
    }}
  >
    {roo ? <RooMark size={14 * S} radius={4} /> : null}
    {brand ? <BrandMark id={brand} size={13 * S} /> : null}
    <span>{name}</span>
    <Icon name="chevron-down" size={12 * S} color={color.mutedFg} />
  </div>
)

export const ModelPill: FC<{ label: string }> = ({ label }) => (
  <div style={pillStyle}>
    <Icon name="cpu" size={12 * S} color={color.mutedFg} />
    <span>{label}</span>
    <Icon name="chevron-down" size={12 * S} color={color.mutedFg} />
  </div>
)

export const SidePanel: FC<{
  width?: number
  height: number
  agent?: ReactNode
  children?: ReactNode
  composer?: ReactNode
  above?: ReactNode
  style?: CSSProperties
}> = ({
  width = 620,
  height,
  agent = <AgentPill roo name="Roo agent" />,
  children,
  composer,
  above,
  style,
}) => (
  <div
    style={{
      width,
      height,
      borderRadius: 24,
      background: '#ffffff',
      border: `1.5px solid ${color.border}`,
      boxShadow:
        '0 40px 90px rgba(233,111,55,0.16), 0 10px 30px rgba(24,24,27,0.08)',
      display: 'flex',
      flexDirection: 'column',
      overflow: 'hidden',
      position: 'relative',
      ...style,
    }}
  >
    <div
      style={{
        height: 46 * S,
        display: 'flex',
        alignItems: 'center',
        padding: `0 ${10 * S}px`,
        gap: 6 * S,
        borderBottom: `1.5px solid ${color.border}`,
        flexShrink: 0,
      }}
    >
      <div style={{ display: 'flex', gap: 6 * S, flex: 1, minWidth: 0 }}>
        {agent}
      </div>
      {(['plus', 'history', 'search', 'ellipsis'] as const).map((name) => (
        <div key={name} style={{ padding: 4 * S, display: 'flex' }}>
          <Icon name={name} size={15 * S} color={color.mutedFg} />
        </div>
      ))}
    </div>
    <div
      style={{
        flex: 1,
        position: 'relative',
        overflow: 'hidden',
        padding: `${12 * S}px ${12 * S}px 0`,
      }}
    >
      {children}
    </div>
    {above}
    {composer ?? <Composer />}
  </div>
)

export const Composer: FC<{
  text?: string
  caret?: boolean
  running?: boolean
  focus?: boolean
  extra?: ReactNode
  micActive?: number
}> = ({ text, caret, running, focus, extra, micActive = 0 }) => {
  const frame = useCurrentFrame()
  const showCaret = caret && Math.floor(frame / 12) % 2 === 0
  return (
    <div
      style={{ padding: `${8 * S}px ${10 * S}px ${6 * S}px`, flexShrink: 0 }}
    >
      {extra}
      <div
        style={{
          borderRadius: 16 * S,
          background: 'rgba(245,244,242,0.8)',
          border: `1.5px solid ${focus ? 'rgba(233,111,55,0.6)' : color.border}`,
          padding: `${9 * S}px ${10 * S}px ${7 * S}px`,
          display: 'flex',
          flexDirection: 'column',
          gap: 8 * S,
        }}
      >
        <div
          style={{
            fontFamily: font.sans,
            fontSize: 13 * S,
            lineHeight: 1.35,
            minHeight: 18 * S,
            color: text ? color.ink : '#a1a1aa',
          }}
        >
          {text || 'Ask anything or tell Roo what to do…'}
          {showCaret ? (
            <span
              style={{
                display: 'inline-block',
                width: 2,
                height: 14 * S,
                background: color.accent,
                marginLeft: 2,
                translate: '0 3px',
              }}
            />
          ) : null}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 * S }}>
          <Icon name="paperclip" size={14 * S} color={color.mutedFg} />
          <div style={{ flex: 1 }} />
          <div
            style={{
              width: 26 * S,
              height: 26 * S,
              borderRadius: 13 * S,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              background:
                micActive > 0
                  ? `rgba(233,111,55,${0.15 + 0.1 * micActive})`
                  : 'transparent',
            }}
          >
            <Icon
              name="mic"
              size={14 * S}
              color={micActive > 0 ? color.accent : color.mutedFg}
            />
          </div>
          {running ? (
            <div
              style={{
                width: 26 * S,
                height: 26 * S,
                borderRadius: 13 * S,
                background: color.red,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <Icon name="square-stop" size={13 * S} color="#fff" />
            </div>
          ) : null}
          <div
            style={{
              width: 26 * S,
              height: 26 * S,
              borderRadius: 13 * S,
              background: color.accent,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <Icon name="send" size={13 * S} color="#fff" />
          </div>
        </div>
      </div>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8 * S,
          padding: `${6 * S}px ${2 * S}px 0`,
          fontFamily: font.sans,
          fontSize: 11 * S,
          color: color.mutedFg,
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 4 * S,
            borderRadius: 999,
            border: '1.5px solid rgba(233,111,55,0.3)',
            background: 'rgba(233,111,55,0.1)',
            color: color.accent,
            padding: `${2 * S}px ${7 * S}px`,
            fontWeight: 500,
          }}
        >
          <Icon name="shield-check" size={11 * S} color={color.accent} />
          Full access
        </div>
        <Icon name="brain" size={12 * S} color={color.mutedFg} />
        <span>Memory</span>
        <div style={{ width: 1.5, height: 14 * S, background: color.border }} />
        <Icon name="layers" size={12 * S} color={color.mutedFg} />
        <Icon name="folder" size={12 * S} color={color.mutedFg} />
        <Icon name="plug-zap" size={12 * S} color={color.mutedFg} />
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Messages                                                            */
/* ------------------------------------------------------------------ */

export const UserBubble: FC<{ children: ReactNode; style?: CSSProperties }> = ({
  children,
  style,
}) => (
  <div
    style={{
      display: 'flex',
      justifyContent: 'flex-end',
      marginBottom: 10 * S,
      ...style,
    }}
  >
    <div
      style={{
        maxWidth: '82%',
        borderRadius: 16 * S,
        background: color.muted,
        border: `1px solid ${color.border}`,
        padding: `${7 * S}px ${11 * S}px`,
        fontFamily: font.sans,
        fontSize: 13 * S,
        lineHeight: 1.4,
        color: color.ink,
      }}
    >
      {children}
    </div>
  </div>
)

export const AssistantText: FC<{
  children: ReactNode
  style?: CSSProperties
}> = ({ children, style }) => (
  <div
    style={{
      fontFamily: font.sans,
      fontSize: 13 * S,
      lineHeight: 1.5,
      color: color.ink,
      marginBottom: 10 * S,
      ...style,
    }}
  >
    {children}
  </div>
)

export type ToolState = 'running' | 'done' | 'pending' | 'approval'

export const StatusIcon: FC<{ state: ToolState; size?: number }> = ({
  state,
  size = 13 * S,
}) => {
  const frame = useCurrentFrame()
  if (state === 'done')
    return <Icon name="circle-check" size={size} color="#22c55e" />
  if (state === 'running')
    return (
      <Icon
        name="loader-circle"
        size={size}
        color={color.accent}
        spin={frame * 12}
      />
    )
  if (state === 'approval')
    return <Icon name="hand" size={size} color={color.accent} />
  return <Icon name="circle-dashed" size={size} color={color.mutedFg} />
}

/** "Bot  N/M actions completed" with its tool rows (ToolBatch.tsx). */
export const ToolBatch: FC<{
  tools: readonly { name: string; state: ToolState; detail?: string }[]
  style?: CSSProperties
}> = ({ tools, style }) => {
  const done = tools.filter((t) => t.state === 'done').length
  return (
    <div style={{ marginBottom: 10 * S, ...style }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 6 * S,
          fontFamily: font.sans,
          fontSize: 12 * S,
          color: color.mutedFg,
          marginBottom: 6 * S,
        }}
      >
        <Icon name="bot" size={13 * S} color={color.mutedFg} />
        {done}/{tools.length} actions completed
        <Icon name="chevron-down" size={12 * S} color={color.mutedFg} />
      </div>
      <div
        style={{
          borderLeft: `1.5px solid ${color.border}`,
          marginLeft: 6 * S,
          paddingLeft: 10 * S,
          display: 'flex',
          flexDirection: 'column',
          gap: 6 * S,
        }}
      >
        {tools.map((tool, i) => (
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: static rows
            key={i}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6 * S,
              fontFamily: font.sans,
              fontSize: 12 * S,
              color: color.ink2,
            }}
          >
            <StatusIcon state={tool.state} size={12 * S} />
            <span>{tool.name}</span>
            {tool.detail ? (
              <span style={{ color: color.mutedFg }}>· {tool.detail}</span>
            ) : null}
          </div>
        ))}
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Files                                                               */
/* ------------------------------------------------------------------ */

export const FILE_ICON: Record<string, { icon: IconName; tint: string }> = {
  xlsx: { icon: 'file-spreadsheet', tint: '#16a34a' },
  csv: { icon: 'file-spreadsheet', tint: '#16a34a' },
  docx: { icon: 'file-text', tint: '#2563eb' },
  pptx: { icon: 'presentation', tint: '#ea580c' },
  pdf: { icon: 'file-text', tint: '#dc2626' },
  png: { icon: 'file-image', tint: '#7c3aed' },
  jpg: { icon: 'file-image', tint: '#7c3aed' },
}

export function fileKind(name: string) {
  const ext = name.split('.').pop() ?? ''
  return FILE_ICON[ext] ?? { icon: 'file' as const, tint: color.mutedFg }
}

/** One row of the Files shelf: icon, name, "size · time", actions. */
export const FileRow: FC<{
  name: string
  meta: string
  style?: CSSProperties
}> = ({ name, meta, style }) => {
  const kind = fileKind(name)
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 10 * S,
        padding: `${8 * S}px ${10 * S}px`,
        borderRadius: 10 * S,
        border: `1.5px solid ${color.border}`,
        background: '#ffffff',
        ...style,
      }}
    >
      <div
        style={{
          width: 30 * S,
          height: 30 * S,
          borderRadius: 8 * S,
          background: `${kind.tint}14`,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <Icon name={kind.icon} size={16 * S} color={kind.tint} />
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div
          style={{
            fontFamily: font.sans,
            fontSize: 13 * S,
            fontWeight: 600,
            color: color.ink,
          }}
        >
          {name}
        </div>
        <div
          style={{
            fontFamily: font.sans,
            fontSize: 11 * S,
            color: color.mutedFg,
          }}
        >
          {meta}
        </div>
      </div>
      <Icon name="external-link" size={13 * S} color={color.mutedFg} />
      <Icon name="download" size={13 * S} color={color.mutedFg} />
      <Icon name="folder-open" size={13 * S} color={color.mutedFg} />
    </div>
  )
}

/** File card with a big type icon, used where files fly in or pop out. */
export const FileTile: FC<{
  name: string
  style?: CSSProperties
  size?: number
}> = ({ name, style, size = 1 }) => {
  const kind = fileKind(name)
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 14 * size,
        padding: `${14 * size}px ${22 * size}px ${14 * size}px ${16 * size}px`,
        borderRadius: 18 * size,
        background: '#ffffff',
        border: `1.5px solid ${color.border}`,
        boxShadow: '0 18px 40px rgba(24,24,27,0.10)',
        fontFamily: font.sans,
        fontSize: 26 * size,
        fontWeight: 600,
        color: color.ink,
        whiteSpace: 'nowrap',
        ...style,
      }}
    >
      <div
        style={{
          width: 52 * size,
          height: 52 * size,
          borderRadius: 12 * size,
          background: `${kind.tint}16`,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <Icon name={kind.icon} size={30 * size} color={kind.tint} />
      </div>
      {name}
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Little bits                                                         */
/* ------------------------------------------------------------------ */

export const Badge: FC<{
  children: ReactNode
  tone?: 'muted' | 'outline' | 'accent' | 'green' | 'red'
  style?: CSSProperties
}> = ({ children, tone = 'muted', style }) => {
  const tones: Record<string, CSSProperties> = {
    muted: { background: color.muted, color: color.ink2 },
    outline: {
      background: '#ffffff',
      color: color.ink2,
      border: `1.5px solid ${color.border}`,
    },
    accent: { background: 'rgba(233,111,55,0.12)', color: color.accent },
    green: { background: 'rgba(5,150,105,0.12)', color: color.emerald },
    red: { background: 'rgba(220,38,38,0.10)', color: color.red },
  }
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4 * S,
        borderRadius: 999,
        padding: `${2 * S}px ${8 * S}px`,
        fontFamily: font.sans,
        fontSize: 11 * S,
        fontWeight: 500,
        whiteSpace: 'nowrap',
        ...tones[tone],
        ...style,
      }}
    >
      {children}
    </span>
  )
}

export const Skeleton: FC<{
  width: number | string
  height?: number
  tone?: number
  style?: CSSProperties
}> = ({ width, height = 14, tone = 0.07, style }) => (
  <div
    style={{
      width,
      height,
      borderRadius: height / 2,
      background: `rgba(24,24,27,${tone})`,
      ...style,
    }}
  />
)

export const Card: FC<{ children: ReactNode; style?: CSSProperties }> = ({
  children,
  style,
}) => (
  <div
    style={{
      borderRadius: 14 * S,
      background: '#ffffff',
      border: `1.5px solid ${color.border}`,
      boxShadow:
        '0 30px 70px rgba(233,111,55,0.14), 0 8px 24px rgba(24,24,27,0.07)',
      ...style,
    }}
  >
    {children}
  </div>
)

export const Switch: FC<{ on: boolean }> = ({ on }) => (
  <div
    style={{
      width: 32 * S,
      height: 18 * S,
      borderRadius: 9 * S,
      background: on ? color.ink : '#d4d4d8',
      position: 'relative',
      flexShrink: 0,
    }}
  >
    <div
      style={{
        position: 'absolute',
        top: 2 * S,
        left: on ? 16 * S : 2 * S,
        width: 14 * S,
        height: 14 * S,
        borderRadius: 7 * S,
        background: '#ffffff',
      }}
    />
  </div>
)
