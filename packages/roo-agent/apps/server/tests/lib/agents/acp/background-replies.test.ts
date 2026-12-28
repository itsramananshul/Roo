/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import type { AcpSessionRecord } from 'acpx/runtime'
import { BackgroundReplies } from '../../../../src/lib/agents/acp/background-replies'

const QUIET = 40
const NEXT = 150
const KEY = 'acp:a:c'
const INFO = { agentId: 'a', conversationId: 'c' }

function record(...texts: string[]): AcpSessionRecord {
  return {
    name: KEY,
    acpxRecordId: KEY,
    messages: texts.map((text) =>
      text.startsWith('> ')
        ? { User: { id: text, content: [{ Text: text }] } }
        : { Agent: { content: [{ Text: text }], tool_results: {} } },
    ),
  } as unknown as AcpSessionRecord
}

function watched() {
  const replies = new BackgroundReplies(QUIET, NEXT)
  const heard: { id: string; text: string }[] = []
  replies.subscribe(({ replyId, text }) => heard.push({ id: replyId, text }))
  replies.saved(record('> go', 'Started.'), true)
  replies.watch(KEY, INFO)
  return { replies, heard, texts: () => heard.map(({ text }) => text) }
}

describe('BackgroundReplies', () => {
  it('reports an answer once, whole, after it was written slowly', async () => {
    const { replies, texts } = watched()
    for (const text of ['The', 'The build', 'The build is ready.']) {
      replies.saved(record('> go', `Started.${text}`), false)
      await Bun.sleep(QUIET / 2)
    }
    await Bun.sleep(QUIET * 2)
    replies.saved(record('> go', 'Started.The build is ready.'), false)
    await Bun.sleep(QUIET * 2)
    expect(texts()).toEqual(['The build is ready.'])
  })

  it('reports an answer that goes on again whole under the same id', async () => {
    const { replies, heard, texts } = watched()
    replies.saved(record('> go', 'Started.', 'One'), false)
    await Bun.sleep(QUIET * 2)
    replies.saved(record('> go', 'Started.', 'One', 'Two'), false)
    await Bun.sleep(QUIET * 2)
    expect(texts()).toEqual(['One', 'One\n\nTwo'])
    expect(heard[0]?.id).toBe(heard[1]?.id ?? '')
  })

  it('reports a much later answer by itself', async () => {
    const { replies, heard, texts } = watched()
    replies.saved(record('> go', 'Started.', 'One'), false)
    await Bun.sleep(NEXT * 1.5)
    replies.saved(record('> go', 'Started.', 'One', 'Two'), false)
    await Bun.sleep(QUIET * 2)
    expect(texts()).toEqual(['One', 'Two'])
    expect(heard[0]?.id).not.toBe(heard[1]?.id ?? '')
  })

  it('leaves what the next turn says to that turn', async () => {
    const { replies, texts } = watched()
    // Written while the next message was on its way.
    replies.saved(record('> go', 'Started.', 'Late.', '> next'), true)
    replies.saved(record('> go', 'Started.', 'Late.', '> next', 'New'), true)
    await Bun.sleep(QUIET * 2)
    expect(texts()).toEqual(['Late.'])
  })

  it('says nothing more once it is told to forget', async () => {
    const { replies, texts } = watched()
    replies.saved(record('> go', 'Started.', 'Late.'), false)
    replies.forgetWhere((key) => key === KEY)
    replies.saved(record('> go', 'Started.', 'Late.', 'More.'), false)
    await Bun.sleep(QUIET * 2)
    expect(texts()).toEqual([])
  })
})
