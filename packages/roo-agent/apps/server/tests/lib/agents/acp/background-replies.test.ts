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

const PROMPT_IN = record('> go', 'Started.', '> next')

function watched() {
  const replies = new BackgroundReplies(QUIET, NEXT)
  const heard: { id: string; text: string }[] = []
  replies.subscribe(({ replyId, text }) => heard.push({ id: replyId, text }))
  const say = (text: string, isRunning = false) =>
    replies.heard(
      KEY,
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
      isRunning,
    )
  const useTool = () =>
    replies.heard(KEY, { sessionUpdate: 'tool_call' }, false)
  replies.saved(record('> go'), true)
  replies.watch(KEY, INFO)
  return {
    replies,
    heard,
    say,
    useTool,
    texts: () => heard.map(({ text }) => text),
  }
}

describe('BackgroundReplies', () => {
  it('reports an answer once, whole, after it was written slowly', async () => {
    const { say, texts } = watched()
    for (const text of ['The', ' build', ' is ready.']) {
      say(text)
      await Bun.sleep(QUIET / 2)
    }
    await Bun.sleep(QUIET * 4)
    expect(texts()).toEqual(['The build is ready.'])
  })

  it('reports an answer that goes on again whole under the same id', async () => {
    const { say, useTool, heard, texts } = watched()
    say('One')
    await Bun.sleep(QUIET * 2)
    useTool()
    say('Two')
    await Bun.sleep(QUIET * 2)
    expect(texts()).toEqual(['One', 'One\n\nTwo'])
    expect(heard[0]?.id).toBe(heard[1]?.id ?? '')
  })

  it('reports a much later answer by itself', async () => {
    const { say, heard, texts } = watched()
    say('One')
    await Bun.sleep(NEXT * 1.5)
    say('Two')
    await Bun.sleep(QUIET * 2)
    expect(texts()).toEqual(['One', 'Two'])
    expect(heard[0]?.id).not.toBe(heard[1]?.id ?? '')
  })

  it('takes what was said just before the turn had ended everywhere', async () => {
    const { replies, say, texts } = watched()
    replies.saved(PROMPT_IN, true)
    say('Late', true)
    replies.watch(KEY, INFO)
    say(' answer.')
    await Bun.sleep(QUIET * 2)
    expect(texts()).toEqual(['Late answer.'])
  })

  it('does not take a notice from before the prompt for an answer', async () => {
    const { replies, say, texts } = watched()
    replies.forget(KEY)
    say('Welcome.', true)
    replies.saved(PROMPT_IN, true)
    replies.watch(KEY, INFO)
    await Bun.sleep(QUIET * 2)
    expect(texts()).toEqual([])
  })

  it('reports what came before the next prompt as soon as that is in', () => {
    const { replies, say, texts } = watched()
    // Written while the next message was on its way.
    say('Late.', true)
    replies.saved(PROMPT_IN, true)
    expect(texts()).toEqual(['Late.'])
  })

  it('says nothing more once it is told to forget', async () => {
    const { replies, say, texts } = watched()
    say('Late.')
    replies.forgetWhere((key) => key === KEY)
    say('More.')
    await Bun.sleep(QUIET * 2)
    expect(texts()).toEqual([])
  })
})
