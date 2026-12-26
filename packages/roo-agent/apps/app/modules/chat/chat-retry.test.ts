/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import type { UIMessage } from 'ai'
import {
  lacksAnswer,
  lastRequest,
  retryStep,
  runRetryLastTurn,
  savedAnswer,
  withRetriedTurn,
} from './chat-retry'
import { messageFiles } from './conversation-branch'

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
  const asked = said('p1', 'user', 'book a table')
  const shown = [asked]

  it('sends a failed message again, whatever part of a reply it had', () => {
    const messages = [asked, note]
    expect(retryStep(shown, { status: 'failed', messages })).toBe('resend')
    messages.splice(1, 0, said('s2', 'assistant', 'Looking'))
    expect(retryStep(shown, { status: 'aborted', messages })).toBe('resend')
  })

  it('goes on with the queued message when only that one failed', () => {
    const messages = [
      asked,
      said('s2', 'assistant', 'Booked'),
      said('s3', 'user', 'and a taxi'),
    ]
    expect(retryStep(shown, { status: 'failed', messages })).toBe(
      'resend-later',
    )
  })

  it('knows a message by the note of a run resumed after a restart', () => {
    const resumed = (requestId: string) => [
      said('s1', 'user', 'continue', {
        runResumed: true,
        request: 'book a table',
        requestId,
      }),
    ]
    const step = (requestId: string) =>
      retryStep(shown, { status: 'running', messages: resumed(requestId) })
    expect(step('p1')).toBe('show-run')
    expect(step('other')).toBe('resend')
  })

  it('does not take the same words from elsewhere for this message', () => {
    const answered = [
      said('s1', 'user', 'book a table'),
      said('r1', 'assistant', 'Booked'),
    ]
    const state = { status: 'completed' as const, messages: answered }
    expect(retryStep([...answered, asked], state)).toBe('resend')
    expect(retryStep(shown, state)).toBe('resend')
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

  it('is not a warning from Roo itself', () => {
    const warning = said('w', 'assistant', 'Careful', { rooNotice: true })
    const reply = said('r', 'assistant', 'Booked')
    expect(savedAnswer([asked], [asked, warning])).toBe(false)
    expect(savedAnswer([asked], [asked, reply, warning])).toBe(true)
  })
})

describe('withRetriedTurn', () => {
  const asked = said('p1', 'user', 'book a table')
  const partial = said('r', 'assistant', 'Looking')
  /** Ids, with the note this adds as `new`. */
  const ids = (messages: UIMessage[]) =>
    withRetriedTurn(messages).map((message) =>
      messages.includes(message) ? message.id : 'new',
    )

  it('moves undelivered notes before a message without an answer', () => {
    const blank: UIMessage = {
      id: 'blank',
      role: 'assistant',
      parts: [{ type: 'step-start' }],
    }
    expect(ids([asked])).toEqual(['p1'])
    expect(ids([asked, note])).toEqual(['note', 'p1'])
    expect(ids([asked, blank])).toEqual(['p1'])
  })

  it('keeps a warning from Roo, which is no reply', () => {
    const warning = said('w', 'assistant', 'Careful', { rooNotice: true })
    expect(ids([asked, warning])).toEqual(['w', 'p1'])
  })

  it('keeps a partial reply and goes on after it', () => {
    const before = said('n1', 'user', 'go on', { turnContinued: true })
    expect(ids([asked, partial, note])).toEqual(['p1', 'r', 'note', 'new'])
    expect(ids([asked, partial, before])).toEqual(['p1', 'r', 'new'])
  })
})

describe('messages of an older version', () => {
  const old = (role: UIMessage['role'], parts?: unknown): UIMessage =>
    ({ id: `old-${role}`, role, content: 'old words', parts }) as never

  it('do not keep Try again from working', () => {
    for (const parts of [undefined, null, 'old', [null], [{ text: 'old' }]]) {
      const asked = old('user', parts)
      expect(lastRequest([asked])).toEqual({ id: 'old-user', text: '' })
      expect(messageFiles(asked)).toEqual([])
      const answered = [asked, old('assistant', parts)]
      expect(withRetriedTurn(answered).slice(0, 2)).toEqual(answered)
    }
  })
})

describe('lacksAnswer', () => {
  const asked = said('p1', 'user', 'book a table')
  const reply = said('r', 'assistant', 'Booked')
  const cut = said('r', 'assistant', 'Looking', { replyCutOff: true })
  const undelivered = said('n', 'user', 'near me', { undeliveredSteer: true })
  const notice = said('w', 'assistant', 'Not saved', { rooNotice: true })
  const abandoned = said('a', 'assistant', 'Not resumed', {
    runAbandoned: 'too_old',
  })
  const goOn = said('g', 'user', 'go on', { turnContinued: true })
  const blank: UIMessage = {
    id: 'blank',
    role: 'assistant',
    parts: [{ type: 'step-start' }],
  }

  it('is true without a reply, or with one that broke off', () => {
    for (const after of [
      [],
      [blank],
      [undelivered],
      [notice],
      [abandoned],
      [cut],
      [cut, notice],
      [cut, undelivered],
      [cut, goOn],
      [reply, said('p2', 'user', 'and a taxi')],
    ]) {
      expect(lacksAnswer([asked, ...after])).toBe(true)
    }
  })

  it('is false with a complete reply, or without a request', () => {
    for (const messages of [
      [],
      [notice],
      [reply],
      [asked, reply],
      [asked, reply, notice],
      [asked, reply, undelivered],
      [asked, cut, goOn, reply],
    ]) {
      expect(lacksAnswer(messages)).toBe(false)
    }
  })
})
