/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * In a long chat only what changed may be drawn again: a typed letter or a
 * piece of a reply used to redraw every message and every button under it.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import type { UIMessage } from 'ai'
import { parseHTML } from 'linkedom'
import { createElement, type FC, type ReactNode, useState } from 'react'
import type { Root } from 'react-dom/client'

const dom = parseHTML('<!doctype html><html><body></body></html>')
Object.assign(globalThis, {
  window: Object.assign(dom.window, { event: undefined }),
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  HTMLIFrameElement: dom.HTMLIFrameElement ?? class {},
  Node: dom.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
})

const box: FC<{ children?: ReactNode }> = ({ children }) =>
  createElement('div', null, children)
const nothing = () => null

/** Messages and buttons drawn since the last `takeDrawn`. */
let drawn = { messages: 0, buttons: 0 }
let buttons: { label: string; onClick: () => unknown }[] = []
const takeDrawn = () => {
  const taken = drawn
  drawn = { messages: 0, buttons: 0 }
  buttons = []
  return taken
}

mock.module('@/assets/roo_panda_face.png', () => ({ default: 'panda.png' }))
mock.module('@wxt-dev/storage', () => ({
  storage: { defineItem: () => ({}) },
}))
mock.module('@/components/ai-elements/conversation', () => ({
  Conversation: box,
  ConversationContent: box,
  ConversationScrollButton: nothing,
}))
mock.module('@/components/ai-elements/message', () => ({
  Message: (props: { children?: ReactNode }) => {
    drawn.messages++
    return box(props)
  },
  MessageContent: box,
  MessageResponse: box,
  MessageActions: box,
  MessageAction: (props: {
    label: string
    tooltip: string
    onClick: () => unknown
  }) => {
    drawn.buttons++
    buttons.push(props)
    return createElement('i', null, `[${props.tooltip}]`)
  },
}))
mock.module('@/components/ui/dialog', () => ({
  Dialog: nothing,
  DialogContent: nothing,
  DialogDescription: nothing,
  DialogFooter: nothing,
  DialogHeader: nothing,
  DialogTitle: nothing,
}))
mock.module('@/modules/playbooks/playbooks.hooks', () => ({
  useSavePlaybookFromConversation: () => ({
    isPending: false,
    mutate: (input: unknown) => calls.push(['save', input]),
  }),
}))
mock.module('./BranchedFromLink', () => ({ BranchedFromLink: nothing }))
mock.module('./ConnectAppCard', () => ({ ConnectAppCard: nothing }))
mock.module('./JtbdPopup', () => ({ JtbdPopup: nothing }))
mock.module('./MessagePreviews', () => ({
  LOCAL_FILE_MARKDOWN_COMPONENTS: {},
  MessagePreviews: nothing,
}))
mock.module('./SteerQueueBubbles', () => ({ SteerQueueBubbles: nothing }))

const calls: unknown[][] = []
let messages: UIMessage[] = []
let status = 'ready'
let update: () => void
mock.module('@/modules/chat/chat-session.hooks', () => ({
  // Like the real one: every value is new on each render.
  useChatSession: () => {
    const [version, setVersion] = useState(0)
    update = () => setVersion((value) => value + 1)
    return {
      conversationId: 'c1',
      messages,
      status,
      branchFromMessage: async (message: UIMessage) => {
        calls.push(['branch', message.id, version])
      },
    }
  },
}))
mock.module('@/modules/mcp/sync-remote-integrations.hooks', () => ({
  useSyncRemoteIntegrations: () => ({ hasSynced: true }),
}))

const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
const { ChatSessionProvider, useChatSessionContext } = await import(
  '@/modules/chat/chat-session-context'
)
const { ChatMessages } = await import('./ChatMessages')

const PAIRS = 50

function message(id: string, role: UIMessage['role'], text = id): UIMessage {
  return { id, role, parts: [{ type: 'text', text }] }
}

let type: (input: string) => void

/** The message box and the transcript share a parent, as in Chat.tsx. */
function Panel() {
  const session = useChatSessionContext()
  const [input, setInput] = useState('')
  type = setInput
  return createElement(
    'div',
    null,
    createElement(ChatMessages, {
      messages: session.messages,
      status: session.status,
      getActionForMessage: () => undefined,
      showJtbdPopup: false,
      showDontShowAgain: false,
      onTakeSurvey: () => {},
      onDismissJtbdPopup: () => {},
    }),
    createElement('p', null, input),
  )
}

let root: Root

beforeEach(async () => {
  calls.length = 0
  takeDrawn()
  status = 'ready'
  messages = Array.from({ length: PAIRS }, (_, index) => [
    message(`q${index}`, 'user'),
    message(`a${index}`, 'assistant'),
  ]).flat()
  const container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root.render(createElement(ChatSessionProvider, null, createElement(Panel)))
  })
})

afterEach(async () => {
  await act(async () => root.unmount())
  document.body.innerHTML = ''
})

/** A reply is going: its question and the first piece are in the chat. */
async function startReply() {
  status = 'streaming'
  messages = [
    ...messages,
    message('question', 'user'),
    message('reply', 'assistant', 'one'),
  ]
  await act(async () => update())
}

describe('a long chat', () => {
  it('redraws no message for a typed letter', async () => {
    expect(takeDrawn().messages).toBe(PAIRS * 2)
    await act(async () => type('h'))
    expect(document.body.textContent).toContain('h')
    expect(takeDrawn()).toEqual({ messages: 0, buttons: 0 })
  })

  it('redraws only the reply for a piece of it', async () => {
    await startReply()
    takeDrawn()
    messages = [
      ...messages.slice(0, -1),
      message('reply', 'assistant', 'one two'),
    ]
    await act(async () => update())
    expect(document.body.textContent).toContain('one two')
    expect(takeDrawn()).toEqual({ messages: 1, buttons: 0 })
  })

  it('shows that the agent works on the buttons, and its end', async () => {
    const hint = 'the current run keeps going'
    expect(document.body.textContent).not.toContain(hint)
    await startReply()
    expect(document.body.textContent).toContain(hint)
    expect(buttons.some(({ label }) => label === 'Edit and resend')).toBe(true)
    status = 'ready'
    takeDrawn()
    await act(async () => update())
    expect(document.body.textContent).not.toContain(hint)
    // The finished reply gets its buttons.
    expect(buttons.map(({ label }) => label)).toContain('Save as playbook')
  })

  it('acts on the chat as it is now, not as it was when drawn', async () => {
    const button = (label: string) =>
      buttons.find((each) => each.label === label)
    const branch = button('Branch from here')
    const save = button('Save as playbook')
    await startReply()
    await act(async () => {
      await branch?.onClick()
      save?.onClick()
    })
    expect(calls[0]).toEqual(['branch', 'q0', 1])
    expect(calls[1]).toMatchObject(['save', { messageId: 'a0' }])
  })
})
