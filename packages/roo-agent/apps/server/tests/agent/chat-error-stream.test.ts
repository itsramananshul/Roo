/**
 * Proves a model failure survives to the wire. The AI SDK masks stream errors
 * unless an onError is supplied, so this asserts the emitted SSE frame carries
 * the classified envelope rather than "An error occurred."
 */

import { describe, expect, it } from 'bun:test'
import { APICallError } from '@ai-sdk/provider'
import { parseChatErrorEnvelope } from '@roo/shared/schemas/chat-error'
import { createAgentUIStreamResponse, ToolLoopAgent, tool } from 'ai'
import { MockLanguageModelV3 } from 'ai/test'
import { z } from 'zod'
import { streamErrorText, toChatErrorText } from '../../src/agent/chat-error'
import { markToolErrors } from '../../src/agent/tool-errors'

function rateLimited(): APICallError {
  return new APICallError({
    message: 'Too many requests',
    url: 'https://openrouter.ai/api/v1/chat/completions',
    requestBodyValues: {},
    statusCode: 429,
    responseBody: JSON.stringify({
      error: { code: 'RATE_LIMITED', message: 'Too many requests' },
    }),
    isRetryable: false,
    data: { code: 'RATE_LIMITED' },
  })
}

async function readErrorFrame(response: Response): Promise<string | null> {
  const body = await response.text()
  for (const line of body.split('\n')) {
    if (!line.startsWith('data: ')) continue
    const payload = line.slice(6)
    if (payload === '[DONE]') continue
    const chunk = JSON.parse(payload)
    if (chunk.type === 'error') return chunk.errorText
  }
  return null
}

function agentThatFails(error: unknown): ToolLoopAgent {
  return new ToolLoopAgent({
    model: new MockLanguageModelV3({
      doStream: async () => {
        throw error
      },
    }),
  })
}

describe('chat stream error propagation', () => {
  it('emits the classified envelope instead of the SDK mask', async () => {
    const response = await createAgentUIStreamResponse({
      agent: agentThatFails(rateLimited()),
      uiMessages: [
        { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
      ],
      onError: (error: unknown) =>
        toChatErrorText(error, { provider: 'openrouter' }),
    })

    const errorText = await readErrorFrame(response)

    expect(errorText).not.toBeNull()
    expect(errorText).not.toBe('An error occurred.')

    const envelope = parseChatErrorEnvelope(errorText as string)
    expect(envelope?.code).toBe('rate_limited')
    expect(envelope?.message).toBe('Too many requests')
    expect(envelope?.retryable).toBe(true)
    expect(envelope?.statusCode).toBe(429)
    expect(envelope?.provider).toBe('openrouter')
  })

  it('masks the failure when no onError is supplied (the bug being fixed)', async () => {
    const response = await createAgentUIStreamResponse({
      agent: agentThatFails(rateLimited()),
      uiMessages: [
        { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
      ],
    })

    expect(await readErrorFrame(response)).toBe('An error occurred.')
  })
})

describe('chat stream tool errors', () => {
  const usage = {
    inputTokens: {
      total: 10,
      noCache: 10,
      cacheRead: undefined,
      cacheWrite: undefined,
    },
    outputTokens: { total: 5, reasoning: undefined },
  }

  async function readChunks(response: Response): Promise<unknown[]> {
    const body = await response.text()
    const chunks: unknown[] = []
    for (const line of body.split('\n')) {
      if (!line.startsWith('data: ')) continue
      const payload = line.slice(6)
      if (payload === '[DONE]') continue
      chunks.push(JSON.parse(payload))
    }
    return chunks
  }

  function agentWithTool(parts: unknown[]): ToolLoopAgent {
    let call = 0
    return new ToolLoopAgent({
      model: new MockLanguageModelV3({
        doStream: async () => {
          call += 1
          return {
            stream: new ReadableStream({
              start(controller) {
                if (call === 1) {
                  for (const part of parts) controller.enqueue(part)
                } else {
                  controller.enqueue({ type: 'text-start', id: 't' })
                  controller.enqueue({
                    type: 'text-delta',
                    id: 't',
                    delta: 'done',
                  })
                  controller.enqueue({ type: 'text-end', id: 't' })
                  controller.enqueue({
                    type: 'finish',
                    finishReason: { unified: 'stop', raw: 'stop' },
                    usage,
                  })
                }
                controller.close()
              },
            }),
          }
        },
      }),
      tools: markToolErrors({
        explode: tool({
          description: 'Always fails.',
          inputSchema: z.object({}),
          execute: async () => {
            throw new Error('Tab crashed')
          },
        }),
        open: tool({
          description: 'Needs a path.',
          inputSchema: z.object({ path: z.string() }),
          execute: async () => 'opened',
        }),
      }),
    })
  }

  it('keeps a thrown tool failure as its plain message', async () => {
    const response = await createAgentUIStreamResponse({
      agent: agentWithTool([
        {
          type: 'tool-call',
          toolCallId: 'c1',
          toolName: 'explode',
          input: '{}',
        },
        {
          type: 'finish',
          finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
          usage,
        },
      ]),
      uiMessages: [
        { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
      ],
      onError: (error: unknown) => streamErrorText(error),
    })
    const chunks = (await readChunks(response)) as Array<{
      type: string
      errorText?: string
    }>
    const errorChunk = chunks.find(
      (chunk) => chunk.type.includes('tool') && chunk.type.includes('error'),
    )
    expect(errorChunk?.errorText).toBe('Tab crashed')
    expect(
      parseChatErrorEnvelope(errorChunk?.errorText ?? '') ?? null,
    ).toBeNull()
  })

  it('keeps invalid tool arguments from turning into a chat error', async () => {
    const response = await createAgentUIStreamResponse({
      agent: agentWithTool([
        {
          type: 'tool-call',
          toolCallId: 'c2',
          toolName: 'open',
          input: '{"wrong":1}',
        },
        {
          type: 'finish',
          finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
          usage,
        },
      ]),
      uiMessages: [
        { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
      ],
      onError: (error: unknown) => streamErrorText(error),
    })
    const chunks = (await readChunks(response)) as Array<{
      type: string
      errorText?: string
    }>
    const errorChunk = chunks.find(
      (chunk) => chunk.type.includes('tool') && chunk.type.includes('error'),
    )
    expect(errorChunk?.errorText).toBeTruthy()
    expect(parseChatErrorEnvelope(errorChunk?.errorText ?? '')).toBeNull()
  })
})
