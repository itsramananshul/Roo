/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import type { UIMessage } from 'ai'
import { shortenHistory } from '../../../../src/lib/agents/acp/shorten-history'

function say(id: string, text: string): UIMessage {
  return { id, role: 'user', parts: [{ type: 'text', text }] }
}

const textOf = (message?: UIMessage) =>
  message?.parts.map((part) => (part.type === 'text' ? part.text : '')).join('')

describe('shortenHistory', () => {
  it('leaves a chat that fits as it is, however long the new message', () => {
    const chat = [say('1', 'hello'), say('2', 'x'.repeat(5_000))]
    expect(shortenHistory(chat, 1_000)).toEqual(chat)
  })

  it('shortens the longest message and keeps the others whole', () => {
    const chat = [say('1', 'hello'), say('2', 'x'.repeat(9_000)), say('3', '?')]
    const short = shortenHistory(chat, 2_000)
    expect(short.map((message) => message.id)).toEqual(['1', '2', '3'])
    expect(short[0]).toEqual(chat[0])
    expect(textOf(short[1])).toStartWith(`${'x'.repeat(500)}\n[The rest`)
    expect(short[2]).toEqual(chat[2])
  })

  it('leaves out a picture that is too large, not its text', () => {
    const url = `data:image/png;base64,${'A'.repeat(9_000)}`
    const picture: UIMessage = {
      id: '1',
      role: 'user',
      parts: [
        { type: 'text', text: 'my dog' },
        { type: 'file', mediaType: 'image/png', url },
      ],
    }
    const [first] = shortenHistory([picture, say('2', '?')], 2_000)
    expect(first?.parts).toHaveLength(1)
    expect(textOf(first)).toStartWith('my dog\n')
  })

  it('drops the oldest messages when shortening is not enough', () => {
    const chat = Array.from({ length: 50 }, (_, index) =>
      say(String(index), 'x'.repeat(1_000)),
    )
    const short = shortenHistory(chat, 3_000)
    expect(short.length).toBeGreaterThan(2)
    expect(short.length).toBeLessThan(7)
    expect(short.at(-1)).toEqual(chat[49])
    expect(short.at(-2)?.id).toBe('48')
  })

  it('does not cut an emoji in half', () => {
    const chat = [say('1', `x${'🐶'.repeat(2_000)}`), say('2', '?')]
    expect(textOf(shortenHistory(chat, 1_500)[0])).not.toMatch(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/,
    )
  })

  it('reads messages of an older version, without parts', () => {
    const old = { id: 'old', role: 'user', content: 'hi' } as never
    const chat = [old, say('1', 'x'.repeat(5_000)), say('2', '?')]
    const short = shortenHistory(chat, 1_000)
    expect(short.map((message) => message.id)).toEqual(['old', '1', '2'])
    expect(shortenHistory(chat, 1).at(-1)).toEqual(chat[2])
  })
})
