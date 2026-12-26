/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, describe, expect, it } from 'bun:test'
import {
  convertToModelMessages,
  generateText,
  type ModelMessage,
  type UIMessage,
} from 'ai'
import { createCompactionPrepareStep } from '../../src/agent/compaction'
import { stripReasoningParts } from '../../src/agent/message-validation'
import { createLanguageModel } from '../../src/agent/provider-factory'

type Provider = 'openai' | 'azure'
type InputItem = { type?: string; id?: string; role?: string }

const servers: { stop: (force: boolean) => void }[] = []
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true)
})

/** What the provider receives, from a server with OpenAI's pairing rule. */
async function send(provider: Provider, messages: ModelMessage[]) {
  let input: InputItem[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      input = ((await request.json()) as { input: InputItem[] }).input
      const has = (id: string) => input.some((item) => item.id === id)
      if (has('msg_1') && !has('rs_1')) {
        const message =
          "Item 'msg_1' of type 'message' was provided without its required 'reasoning' item: 'rs_1'."
        return Response.json(
          { error: { message, type: 'invalid_request_error' } },
          { status: 400 },
        )
      }
      return Response.json({
        id: 'resp_2',
        created_at: 1,
        model: 'gpt-5',
        output: [
          {
            type: 'message',
            id: 'msg_2',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'ok', annotations: [] }],
          },
        ],
        usage: { input_tokens: 1, output_tokens: 1 },
      })
    },
  })
  servers.push(server)
  const { model } = await createLanguageModel({
    conversationId: 'c',
    provider,
    model: 'gpt-5',
    apiKey: 'fake',
    baseUrl: `http://127.0.0.1:${server.port}`,
  } as Parameters<typeof createLanguageModel>[0])
  const { text } = await generateText({ model, messages, maxRetries: 0 })
  return { text, input }
}

const reply = (
  provider: Provider,
  reasoning: boolean,
  reasoningText = '',
): UIMessage => ({
  id: 'a',
  role: 'assistant',
  parts: [
    { type: 'step-start' },
    ...(reasoning
      ? [
          {
            type: 'reasoning' as const,
            text: reasoningText,
            providerMetadata: { [provider]: { itemId: 'rs_1' } },
          },
        ]
      : []),
    {
      type: 'text',
      text: 'an answer',
      providerMetadata: {
        [provider]: {
          itemId: reasoning ? 'msg_1' : 'msg_0',
          phase: 'final_answer',
        },
      },
    },
  ],
})
const user = (text: string): UIMessage => ({
  id: text,
  role: 'user',
  parts: [{ type: 'text', text }],
})

describe.each(['openai', 'azure'] as const)(
  '%s reasoning model',
  (provider) => {
    it('accepts the next message after a reply that reasoned', async () => {
      const history = [user('hello'), reply(provider, true), user('and now')]
      const { text, input } = await send(
        provider,
        await convertToModelMessages(stripReasoningParts(history)),
      )
      expect(text).toBe('ok')
      // Sent in full, with everything but the id.
      expect(input[1]).toMatchObject({
        role: 'assistant',
        content: 'an answer',
        phase: 'final_answer',
      })
    })

    it('still refers to a stored reply that did not reason', async () => {
      const history = [user('hello'), reply(provider, false), user('and now')]
      const { input } = await send(
        provider,
        await convertToModelMessages(stripReasoningParts(history)),
      )
      expect(input[1]).toEqual({ type: 'item_reference', id: 'msg_0' })
    })

    it('accepts a prompt that was shortened in the middle of a run', async () => {
      const compact = createCompactionPrepareStep({ contextWindow: 20_000 })
      const { messages } = await compact({
        messages: await convertToModelMessages([
          user('hello'),
          reply(provider, true, 'a long thought '.repeat(4_000)),
          user('and now'),
        ]),
        steps: [],
      })
      expect(JSON.stringify(messages)).not.toContain('rs_1')
      expect(JSON.stringify(messages)).toContain('an answer')
      expect((await send(provider, messages)).text).toBe('ok')
    })
  },
)
