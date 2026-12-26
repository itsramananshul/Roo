/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import type { UIMessage } from 'ai'
import {
  retryStep,
  runRetryLastTurn,
  savedAnswer,
  withRetriedMessageLast,
} from './chat-retry'

function deferred() {
  let resolve!: (value: 'show-run' | 'resend') => void
  const promise = new Promise<'show-run' | 'resend'>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('runRetryLastTurn', () => {
  it('clears the error immediately on the resend branch', async () => {
    const action = deferred()
    const events: string[] = []
    const run = runRetryLastTurn({
      conversation: 'c1',
      lastUserMessageId: 'm1',
      retryAction: () => {
        events.push('retryAction')
        return action.promise
      },
      clearError: () => events.push('clearError'),
      isSameConversation: () => true,
      resend: async () => {
        events.push('resend')
      },
      showRun: async () => {
        events.push('showRun')
      },
    })

    expect(events).toEqual(['clearError', 'retryAction'])
    action.resolve('resend')
    await run
    expect(events).toEqual(['clearError', 'retryAction', 'resend'])
  })

  it('clears the error immediately on the show-run branch', async () => {
    const action = deferred()
    const events: string[] = []
    const run = runRetryLastTurn({
      conversation: 'c1',
      lastUserMessageId: 'm1',
      retryAction: () => {
        events.push('retryAction')
        return action.promise
      },
      clearError: () => events.push('clearError'),
      isSameConversation: () => true,
      resend: async () => {
        events.push('resend')
      },
      showRun: async (conversation) => {
        events.push(`showRun:${conversation}`)
      },
    })

    expect(events).toEqual(['clearError', 'retryAction'])
    action.resolve('show-run')
    await run
    expect(events).toEqual(['clearError', 'retryAction', 'showRun:c1'])
  })

  it('clears the error even when the retry action fails', async () => {
    let cleared = false
    await expect(
      runRetryLastTurn({
        conversation: 'c1',
        lastUserMessageId: undefined,
        retryAction: async () => {
          throw new Error('network')
        },
        clearError: () => {
          cleared = true
        },
        isSameConversation: () => true,
        resend: async () => {},
        showRun: async () => {},
      }),
    ).rejects.toThrow('network')
    expect(cleared).toBe(true)
  })
})

function said(
  id: string,
  role: 'user' | 'assistant',
  text: string,
  metadata?: object,
): UIMessage {
  return { id, role, parts: [{ type: 'text', text }], metadata }
}
const note = said('note', 'user', 'for two', { undeliveredSteer: true })

describe('retryStep', () => {
  const shown = [said('p1', 'user', 'book a table')]

  it('sends a failed message again, whatever part of a reply it had', () => {
    const messages = [said('s1', 'user', 'book a table'), note]
    expect(retryStep(shown, { status: 'failed', messages })).toBe('resend')
    messages.splice(1, 0, said('s2', 'assistant', 'Looking'))
    expect(retryStep(shown, { status: 'aborted', messages })).toBe('resend')
  })

  it('goes on with the queued message when only that one failed', () => {
    const messages = [
      said('s1', 'user', 'book a table'),
      said('s2', 'assistant', 'Booked'),
      said('s3', 'user', 'and a taxi'),
    ]
    expect(retryStep(shown, { status: 'failed', messages })).toBe(
      'resend-later',
    )
  })

  it('knows a message by the note of a run resumed after a restart', () => {
    const messages = [
      said('s1', 'user', 'continue', {
        runResumed: true,
        request: 'book a table',
      }),
    ]
    expect(retryStep(shown, { status: 'running', messages })).toBe('show-run')
  })

  it('does not take the same words asked earlier for this message', () => {
    const answered = [
      said('s1', 'user', 'book a table'),
      said('r1', 'assistant', 'Booked'),
    ]
    const state = { status: 'completed' as const, messages: answered }
    expect(retryStep([...answered, ...shown], state)).toBe('resend')
    expect(retryStep(shown, state)).toBe('show-run')
  })
})

describe('savedAnswer', () => {
  const asked = said('p1', 'user', 'book a table')

  it('is a reply to the message, not a note that its run was dropped', () => {
    const reply = said('r', 'assistant', 'Booked')
    const dropped = { ...reply, metadata: { runAbandoned: 'too_old' } }
    expect(savedAnswer([asked], [asked, reply])).toBe(true)
    expect(savedAnswer([asked], [asked, dropped])).toBe(false)
    expect(savedAnswer([asked], [asked])).toBe(false)
  })
})

describe('withRetriedMessageLast', () => {
  it('moves undelivered notes before the message that failed', () => {
    const ids = (messages: UIMessage[]) =>
      withRetriedMessageLast(messages).map((message) => message.id)
    const asked = said('p1', 'user', 'book a table')
    const partial = said('r', 'assistant', 'Looking')
    expect(ids([asked])).toEqual(['p1'])
    expect(ids([asked, note])).toEqual(['note', 'p1'])
    expect(ids([asked, partial, note])).toEqual(['note', 'p1', 'r'])
  })
})
