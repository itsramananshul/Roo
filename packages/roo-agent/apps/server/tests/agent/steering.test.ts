/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import type { ModelMessage, UIMessage } from 'ai'
import {
  appendSteerModelMessages,
  asUnanswered,
  endsWithAssistantReply,
  insertSteerMessages,
  isAnswer,
  isUndeliveredSteer,
  LATE_REPLY_METADATA,
  latestUserTurn,
  mergeUndeliveredSteers,
  unansweredReason,
  undeliveredSteerMessage,
  withUndeliveredPromptText,
} from '../../src/agent/steering'

const user = (id: string, text = id): UIMessage => ({
  id,
  role: 'user',
  parts: [{ type: 'text', text }],
})
const assistant = (id: string): UIMessage => ({
  id,
  role: 'assistant',
  parts: [{ type: 'text', text: id }],
})
const make = (text: string) => user(`steer:${text}`, text)
const firstText = (message: UIMessage | undefined): string | undefined => {
  const part = message?.parts[0]
  return part?.type === 'text' ? part.text : undefined
}

describe('insertSteerMessages', () => {
  it('places steers inside the current turn, not after the first message', () => {
    const history = [
      user('u1'),
      assistant('a1'),
      user('u2'),
      assistant('a2'),
      user('u3'),
      assistant('a3'),
    ]
    const result = insertSteerMessages(history, ['also b'], make, 'u3')
    expect(result.map((m) => m.id)).toEqual([
      'u1',
      'a1',
      'u2',
      'a2',
      'u3',
      'steer:also b',
      'a3',
    ])
  })

  it('falls back to the latest user message without an anchor', () => {
    const history = [user('u1'), assistant('a1'), user('u2'), assistant('a2')]
    expect(insertSteerMessages(history, ['x'], make).map((m) => m.id)).toEqual([
      'u1',
      'a1',
      'u2',
      'steer:x',
      'a2',
    ])
  })
})

describe('appendSteerModelMessages', () => {
  it('appends after the latest message', () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'now' },
    ]
    const result = appendSteerModelMessages(messages, ['later'])
    expect(result.at(-1)).toEqual({
      role: 'user',
      content: [{ type: 'text', text: 'later' }],
    })
    expect(appendSteerModelMessages(messages, [])).toBe(messages)
  })
})

describe('undelivered steers', () => {
  it('is marked, merged once, and explained in the prompt', () => {
    const note = undeliveredSteerMessage('s1', 'and the footer')
    expect(isUndeliveredSteer(note)).toBe(true)
    expect(isUndeliveredSteer(user('u'))).toBe(false)

    const history = [user('u1'), assistant('a1')]
    const merged = mergeUndeliveredSteers(history, [note])
    expect(merged.map((m) => m.id)).toEqual(['u1', 'a1', 's1'])
    expect(mergeUndeliveredSteers(merged, [note])).toBe(merged)

    const prompt = withUndeliveredPromptText(merged)
    expect(firstText(prompt[2])).toContain('Not delivered')
    expect(firstText(merged[2])).toBe('and the footer')
  })

  it('says the run failed, not that the user stopped it, when it did', () => {
    const note = undeliveredSteerMessage('s1', 'use the EU account', 'failed')
    const [prompt] = withUndeliveredPromptText([note])
    expect(prompt?.parts[0]).toMatchObject({
      type: 'text',
      text: '[Not delivered: the run ended with an error before this message reached you. It is a normal instruction of the user and still counts; act on it together with what follows.]\nuse the EU account',
    })
    expect(firstText(prompt)).not.toContain('user stopped')
  })

  it('counts after a failed run until it was passed on, never after a Stop', () => {
    const failed = undeliveredSteerMessage('s1', 'use the EU account', 'failed')
    const retried = [user('u1'), failed, user('u2')]
    expect(firstText(withUndeliveredPromptText(retried)[1])).toContain(
      'still counts',
    )
    const later = [...retried, assistant('a2'), user('u3')]
    expect(firstText(withUndeliveredPromptText(later)[1])).toBe(
      'use the EU account',
    )

    // What a background task of the failed run said later answers nothing.
    const late = { ...assistant('a1'), metadata: LATE_REPLY_METADATA }
    const afterLate = [user('u1'), failed, late, user('u2')]
    expect(firstText(withUndeliveredPromptText(afterLate)[1])).toContain(
      'still counts',
    )
    // Try again passes it on without a new message.
    const again = [user('u1'), failed, late, assistant('a2'), user('u2')]
    expect(firstText(withUndeliveredPromptText(again)[1])).toBe(
      'use the EU account',
    )

    const stopped = undeliveredSteerMessage('s1', 'use the EU account')
    for (const chat of [
      [user('u1'), stopped, user('u2')],
      [user('u1'), stopped, user('u2'), assistant('a2'), user('u3')],
    ]) {
      expect(firstText(withUndeliveredPromptText(chat)[1])).toContain(
        'Do not act on it unless the user asks again.',
      )
    }
  })

  it('does not count a trailing note against a completed reply', () => {
    const note = undeliveredSteerMessage('s1', 'x')
    expect(endsWithAssistantReply([user('u'), assistant('a'), note])).toBe(true)
    expect(endsWithAssistantReply([user('u'), note])).toBe(false)
  })
})

describe('requests stopped before they began', () => {
  const texts = (message: UIMessage | undefined) =>
    message?.parts.map((part) => (part.type === 'text' ? part.text : part.type))

  it('marks one that was saved when it was sent, where it is', () => {
    const history = [user('u1'), user('u2')]
    const merged = mergeUndeliveredSteers(history, [
      asUnanswered(user('u1'), 'stoppedBeforeStart'),
    ])
    expect(merged.map((each) => each.id)).toEqual(['u1', 'u2'])
    expect(merged.map(unansweredReason)).toEqual([
      'stoppedBeforeStart',
      undefined,
    ])
    expect(history.map(unansweredReason)).toEqual([undefined, undefined])
  })

  it('does not take the report of an earlier task for the answer', () => {
    const stopped = asUnanswered(user('u1'), 'stoppedBeforeAnswer')
    const late = { ...assistant('a1'), metadata: LATE_REPLY_METADATA }
    for (const chat of [
      [stopped, late, user('u2')],
      [stopped, late, late, user('u2')],
    ]) {
      expect(firstText(withUndeliveredPromptText(chat)[0])).toContain(
        'Do not act on it',
      )
    }
    const answered = [stopped, late, assistant('a2'), user('u2')]
    expect(withUndeliveredPromptText(answered)[0]).toBe(stopped)
  })

  it('explains it in the prompt, also when it is only a picture', () => {
    const picture: UIMessage = {
      id: 'p',
      role: 'user',
      parts: [{ type: 'file', mediaType: 'image/png', url: 'data:,' }],
    }
    const [sent] = withUndeliveredPromptText([
      asUnanswered(picture, 'stoppedBeforeStart'),
    ])
    expect(texts(sent)).toEqual([
      expect.stringContaining('the user stopped this before you began'),
      'file',
    ])
  })

  it('goes to an agent that already knows the chat, with the next one', () => {
    const chat = [
      user('u1'),
      assistant('a1'),
      undeliveredSteerMessage('s1', 'the footer too'),
      asUnanswered(user('u2'), 'stoppedBeforeStart'),
      user('u3'),
    ]
    const [sent, ...rest] = latestUserTurn(withUndeliveredPromptText(chat))
    expect(rest).toEqual([])
    expect(sent?.id).toBe('u3')
    expect(texts(sent)).toEqual([
      expect.stringMatching(/^\[Not delivered.*\n.*the footer too/s),
      expect.stringMatching(/^\[Not started/),
      'u2',
      'u3',
    ])
  })

  it('leaves out what the agent was given or answered', () => {
    const answered = [
      asUnanswered(user('u1'), 'stoppedBeforeStart'),
      user('u2'),
    ]
    const chat = [...answered, assistant('a1'), user('u3'), user('u4')]
    expect(latestUserTurn(chat)).toEqual([user('u4')])
    expect(latestUserTurn([assistant('a1')])).toEqual([])
  })
})

describe('messages of an older version', () => {
  const old = (role: UIMessage['role'], parts?: unknown, metadata?: unknown) =>
    ({ id: 'old', role, content: 'old words', parts, metadata }) as never
  const UNREADABLE = [undefined, null, 'old', [null], [{ text: 'old' }]]

  it('are the answer an agent gave', () => {
    for (const parts of UNREADABLE) {
      expect(isAnswer(old('assistant', parts))).toBe(true)
      expect(isAnswer(old('user', parts))).toBe(false)
    }
    expect(isAnswer(old('assistant', []))).toBe(false)
  })

  it('do not keep the next message from its agent', () => {
    for (const parts of UNREADABLE) {
      const next = user('next')
      for (const metadata of [
        undefined,
        { undeliveredSteer: true },
        { refusedBeforeStart: true },
      ]) {
        const before = [old('user', parts, metadata), next]
        expect(latestUserTurn(before)[0]?.parts).toEqual(next.parts)
        expect(withUndeliveredPromptText(before)[1]).toBe(next)
      }
      expect(latestUserTurn([old('assistant', parts), next])).toEqual([next])
    }
  })
})
