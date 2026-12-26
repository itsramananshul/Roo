/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { beforeEach, describe, expect, it, mock } from 'bun:test'
import {
  mountTree,
  resetServer,
  savedConversation,
  server,
} from '@/modules/chat/chat-session.test-harness'

type ListProps = Parameters<
  typeof import('./components/ConversationList')['ConversationList']
>[0]
let list: ListProps
mock.module('./components/ConversationList', () => ({
  ConversationList: (props: ListProps) => {
    list = props
    return null
  },
}))
const errors: string[] = []
mock.module('sonner', () => ({
  toast: { error: (message: string) => errors.push(message) },
}))

const { createElement } = await import('react')
const { Route, Routes, useLocation, useNavigate } = await import('react-router')
const { ChatHistory } = await import('./ChatHistory')
const { ChatSessionProvider, useChatSessionContext } = await import(
  '@/modules/chat/chat-session-context'
)

const ID = '00000000-0000-4000-8000-00000000000c'
const OTHER = '00000000-0000-4000-8000-00000000000d'
let session: ReturnType<typeof useChatSessionContext>
let navigate: ReturnType<typeof useNavigate>
let path: string
/** Every conversation the panel has shown. */
const shown = new Set<string>()
function Probe() {
  session = useChatSessionContext()
  shown.add(session.conversationId)
  navigate = useNavigate()
  path = useLocation().pathname
  return null
}

/** The side panel with ID open, then its history on top. */
async function openHistory() {
  const panel = await mountTree(
    createElement(
      ChatSessionProvider,
      null,
      createElement(Probe),
      createElement(
        Routes,
        null,
        createElement(Route, {
          path: '/history',
          element: createElement(ChatHistory),
        }),
        createElement(Route, { path: '*', element: null }),
      ),
    ),
    `/?conversationId=${ID}`,
  )
  await panel.settle()
  expect(session.conversationId).toBe(ID)
  await panel.run(() => navigate('/history'))
  shown.clear()
  return panel
}

beforeEach(async () => {
  await resetServer()
  errors.length = 0
  savedConversation({ id: ID, targetType: 'browseros' }, 'old', 'answer')
  savedConversation({ id: OTHER, targetType: 'browseros' }, 'other', 'x')
})

describe('deleting a conversation from the history', () => {
  it('also leaves it when it is the one that is open', async () => {
    const panel = await openHistory()
    await panel.run(() => list.onDelete?.(ID))
    expect(server.saved.has(ID)).toBe(false)
    expect(session.conversationId).not.toBe(ID)
    expect(session.messages).toEqual([])
    expect(path).toBe('/history')
    await panel.unmount()
  })

  it('keeps the open one when another is deleted', async () => {
    const panel = await openHistory()
    await panel.run(() => list.onDelete?.(OTHER))
    expect(session.conversationId).toBe(ID)
    expect(session.messages).toHaveLength(2)
    await panel.unmount()
  })

  // The answer can come while the other one loads, or once it is shown.
  for (const loading of [250, 0]) {
    it(`keeps one opened before the answer (loads in ${loading} ms)`, async () => {
      const panel = await openHistory()
      server.delay = (request) =>
        request === `DELETE /conversations/${ID}`
          ? 150
          : request === `GET /conversations/${OTHER}`
            ? loading
            : 0
      await panel.run(() => {
        list.onDelete?.(ID)
        list.onOpen?.(OTHER)
      })
      expect(server.saved.has(ID)).toBe(true)
      await panel.settle(400)

      expect(server.saved.has(ID)).toBe(false)
      expect(session.conversationId).toBe(OTHER)
      expect([...shown]).toEqual([ID, OTHER])
      expect(session.messages).toHaveLength(2)
      expect(server.requests).not.toContain(`DELETE /chat/${OTHER}`)
      await panel.unmount()
    })
  }

  it('leaves it when the user went back to it before the answer', async () => {
    const panel = await openHistory()
    server.delay = (request) => (request.startsWith('DELETE') ? 150 : 0)
    await panel.run(() => {
      list.onDelete?.(ID)
      list.onOpen?.(ID)
    })
    await panel.settle(300)
    expect(session.conversationId).not.toBe(ID)
    expect(session.messages).toEqual([])
    expect(path).toBe('/')
    await panel.unmount()
  })

  it('says so when it could not be deleted', async () => {
    const panel = await openHistory()
    server.refuseDelete = true
    await panel.run(() => list.onDelete?.(ID))
    expect(session.conversationId).toBe(ID)
    expect(errors).toHaveLength(1)
    await panel.unmount()
  })
})
