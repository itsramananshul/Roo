/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import type { ModelMessage, UIMessage } from 'ai'
import {
  appendSteerModelMessages,
  endsWithAssistantReply,
  insertSteerMessages,
  isUndeliveredSteer,
  mergeUndeliveredSteers,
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

  it('does not count a trailing note against a completed reply', () => {
    const note = undeliveredSteerMessage('s1', 'x')
    expect(endsWithAssistantReply([user('u'), assistant('a'), note])).toBe(true)
    expect(endsWithAssistantReply([user('u'), note])).toBe(false)
  })
})
