/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * When Try again is offered for a turn that ended without an error.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { UIMessage } from 'ai'
import {
  holdReply,
  mountSession,
  resetServer,
  routeRunToPanel,
  server,
  shownTexts,
} from './chat-session.test-harness'

const ID = '7b0e7b5e-0000-4000-8000-000000000001'
const CUT = { replyCutOff: true }

const said = (
  role: 'user' | 'assistant',
  text: string,
  metadata?: unknown,
): UIMessage => ({
  id: `${role}-${text}`,
  role,
  metadata,
  parts: [{ type: 'text', text }],
})
const run = (status: string, ...messages: UIMessage[]) => ({
  conversationId: ID,
  runId: 'r1',
  status,
  messages,
})
const save = (...messages: UIMessage[]) =>
  server.saved.set(ID, {
    id: ID,
    targetType: 'browseros',
    providerId: 'openai-1',
    messages,
  })

let panel: Awaited<ReturnType<typeof mountSession>>
const mount = async (url?: string) => {
  panel = await mountSession({ origin: 'sidepanel' }, url)
}
const openSaved = () => mount(`/?conversationId=${ID}`)
const offered = () => panel.session().isUnanswered

beforeEach(resetServer)
afterEach(() => panel.unmount())

describe('after Stop', () => {
  /** Sends a message, has it answered with "working" and stops it. */
  async function stopTurn(answer: (request: UIMessage) => UIMessage[]) {
    server.answer = () => holdReply()
    await mount()
    await panel.run((session) => session.sendMessage({ text: 'book it' }))
    expect(offered()).toBe(false)
    server.stop = (conversationId) => {
      const request = {
        ...said('user', 'book it'),
        id: server.turns[0]?.messageId ?? '',
      }
      server.runs.set(conversationId, {
        ...run('aborted', request, ...answer(request)),
        conversationId,
      })
    }
    await panel.run((session) => session.stop())
  }

  it('is offered for half a reply, and goes on from it', async () => {
    await stopTurn(() => [said('assistant', 'working', CUT)])
    expect(offered()).toBe(true)
    expect(panel.session().chatError).toBeUndefined()

    server.answer = ({ conversationId, messageId = '' }) => {
      server.runs.set(conversationId, {
        ...run(
          'completed',
          { ...said('user', 'book it'), id: messageId },
          said('assistant', 'working', CUT),
          said('user', 'Try again', { turnContinued: true }),
          said('assistant', 'booked'),
        ),
        conversationId,
      })
      return 'booked'
    }
    await panel.run((session) => session.retryLastTurn())
    expect(server.turns).toHaveLength(2)
    expect(server.turns[1]).toMatchObject({
      message: 'book it',
      messageId: server.turns[0]?.messageId,
      retry: true,
    })
    expect(shownTexts(panel.session().messages)).toEqual([
      'user: book it',
      'assistant: working',
      'user: Try again',
      'assistant: booked',
    ])
    expect(offered()).toBe(false)
  })

  it('is offered when nothing was answered yet', async () => {
    await stopTurn(() => [])
    expect(offered()).toBe(true)
    server.answer = () => holdReply()
    await panel.run((session) => void session.retryLastTurn())
    expect(server.turns.map((turn) => turn.retry)).toEqual([undefined, true])
    expect(offered()).toBe(false)
  })

  it('is not offered when the reply was complete by then', async () => {
    await stopTurn(() => [said('assistant', 'working')])
    expect(offered()).toBe(false)
  })

  it('is not offered while the stopped run still goes on', async () => {
    server.answer = () => holdReply()
    await mount()
    await panel.run((session) => session.sendMessage({ text: 'book it' }))
    server.follow = () => holdReply()
    const { conversationId } = panel.session()
    server.runs.set(conversationId, {
      ...run('running', said('user', 'book it')),
      conversationId,
    })
    await panel.run((session) => session.stop())
    expect(offered()).toBe(false)
  })
})

describe('after a reload of the panel', () => {
  it('is offered for a reply that broke off', async () => {
    await routeRunToPanel(
      run('aborted', said('user', 'book it'), said('assistant', 'half', CUT)),
    )
    await mount()
    expect(shownTexts(panel.session().messages)).toHaveLength(2)
    expect(offered()).toBe(true)
  })

  it('is not offered for a complete answer', async () => {
    await routeRunToPanel(
      run('completed', said('user', 'book it'), said('assistant', 'booked')),
    )
    await mount()
    expect(shownTexts(panel.session().messages)).toHaveLength(2)
    expect(offered()).toBe(false)
  })

  it('is not offered while the run goes on', async () => {
    server.follow = () => holdReply()
    await routeRunToPanel(run('running', said('user', 'book it')))
    await mount()
    expect(offered()).toBe(false)
  })
})

describe('after a restart of Roo', () => {
  it('is offered for a message without an answer, and sends it once', async () => {
    save(said('user', 'book it'))
    await openSaved()
    expect(offered()).toBe(true)
    await panel.run((session) => session.retryLastTurn())
    expect(server.turns).toHaveLength(1)
    expect(server.turns[0]).toMatchObject({ message: 'book it', retry: true })
    expect(shownTexts(panel.session().messages)).toEqual([
      'user: book it',
      'assistant: ok',
    ])
    expect(offered()).toBe(false)
  })

  it('is offered when only a message of Roo itself follows', async () => {
    save(
      said('user', 'book it'),
      said('assistant', 'Not resumed', { runAbandoned: 'too_old' }),
    )
    await openSaved()
    expect(offered()).toBe(true)
  })

  it('is not offered for a complete answer', async () => {
    save(said('user', 'book it'), said('assistant', 'booked'))
    await openSaved()
    expect(offered()).toBe(false)
  })

  it('waits while the run is being resumed', async () => {
    save(said('user', 'book it'), said('assistant', 'half', CUT))
    server.resuming.add(ID)
    await openSaved()
    expect(shownTexts(panel.session().messages)).toHaveLength(2)
    expect(offered()).toBe(false)
    // It could not be resumed after all.
    server.resuming.clear()
    await panel.settle(2_100)
    expect(offered()).toBe(true)
  })

  it('leaves the button to the error when there is one', async () => {
    save(said('user', 'book it'))
    await openSaved()
    server.answer = () => ({ status: 500, error: 'boom' })
    await panel.run((session) => session.retryLastTurn())
    expect(panel.session().chatError).toBeDefined()
    expect(offered()).toBe(false)
  })
})

it('is not offered in an empty chat', async () => {
  await mount()
  expect(offered()).toBe(false)
})
