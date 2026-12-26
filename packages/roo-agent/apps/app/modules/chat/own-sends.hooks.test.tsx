/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * What counts as the user's own send, over the real session and a scripted
 * server. ChatMessages.scroll.test.tsx covers what the transcript does then.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { UIMessage } from 'ai'
import {
  holdReply,
  mountTree,
  resetServer,
  server,
} from './chat-session.test-harness'

const { createElement } = await import('react')
const { toast } = await import('sonner')
const { queueStyleStorage } = await import('@/lib/theme/queue-style-storage')
const { ChatSessionProvider, useChatSessionContext } = await import(
  './chat-session-context'
)
const { SteerQueueBubbles } = await import(
  '@/screens/sidepanel/index/SteerQueueBubbles'
)
const { SteerQueueCard } = await import(
  '@/screens/sidepanel/index/SteerQueueCard'
)

type Session = ReturnType<typeof useChatSessionContext>

let session: Session
let chat: Awaited<ReturnType<typeof mountTree>>

function Surface() {
  session = useChatSessionContext()
  return [
    createElement(SteerQueueBubbles, { key: 'bubbles' }),
    createElement(SteerQueueCard, { key: 'card' }),
  ]
}

beforeEach(async () => {
  await resetServer()
  chat = await mountTree(
    createElement(ChatSessionProvider, null, createElement(Surface)),
  )
})

afterEach(async () => {
  toast.dismiss()
  await chat.unmount()
})

/** What presses Retry in the notice about a message that was not sent. */
function offeredRetry() {
  const [failed] = toast.getToasts()
  const action = failed && 'action' in failed ? failed.action : undefined
  if (!action || typeof action !== 'object' || !('onClick' in action)) {
    throw new Error('Nothing offers to retry')
  }
  return () => action.onClick({} as never)
}

/** Sends a message to an agent that keeps working on it. */
async function startWork() {
  server.answer = holdReply
  await chat.run(() => session.sendMessage({ text: 'hello' }))
  expect(session.status).toBe('streaming')
  expect(session.ownSends).toBe(1)
}

describe('the sends that are the user’s own', () => {
  it('include Retry on a message the agent could not be given', async () => {
    await startWork()
    server.refuseSteer = true
    await chat.run(() => session.steerMessage({ text: 'and this' }))
    expect(session.ownSends).toBe(2)

    const retry = offeredRetry()
    server.refuseSteer = false
    server.requests.length = 0
    await chat.run(retry)
    expect(server.requests).toContain(
      `POST /chat/${session.conversationId}/steer`,
    )
    expect(session.ownSends).toBe(3)
  })

  it('leave out Retry on a message for a chat that is not open', async () => {
    await startWork()
    const written = session.conversationId
    server.refuseSteer = true
    await chat.run(() => session.steerMessage({ text: 'and this' }))
    const retry = offeredRetry()
    await chat.run(() => session.resetConversation())
    expect(session.conversationId).not.toBe(written)
    server.refuseSteer = false
    server.requests.length = 0
    await chat.run(retry)
    expect(server.requests).toContain(`POST /chat/${written}/steer`)
    expect(session.ownSends).toBe(2)
  })

  it.each(['card', 'bubbles'] as const)(
    'include sending a waiting message now from the %s',
    async (style) => {
      server.waiting = [
        {
          id: 'waiting',
          text: 'and this',
          createdAt: 1,
          updatedAt: 1,
          state: 'queued',
        },
      ]
      await chat.run(() => queueStyleStorage.setValue(style))
      await startWork()
      await chat.settle()
      const now = document.querySelector('[title^="Interrupt Roo"]')
      if (!now) throw new Error('Nothing offers to send it now')
      await chat.run(() =>
        now.dispatchEvent(new window.Event('click', { bubbles: true })),
      )
      expect(server.requests).toContain(
        `POST /chat/${session.conversationId}/steers/waiting/now`,
      )
      expect(session.ownSends).toBe(2)
    },
  )

  it('leave out handing a refused message to the run that is going', async () => {
    server.answer = () => ({
      status: 409,
      error: 'An agent turn is already running',
    })
    server.runs.set(session.conversationId, {
      conversationId: session.conversationId,
      runId: 'run-1',
      status: 'running',
      messages: [] as UIMessage[],
    })
    server.follow = holdReply
    await chat.run(() => session.sendMessage({ text: 'hello' }))
    await chat.settle()
    expect(server.requests).toContain(
      `POST /chat/${session.conversationId}/steer`,
    )
    expect(session.ownSends).toBe(1)
  })
})
