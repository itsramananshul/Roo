import { afterEach, describe, expect, it } from 'bun:test'
import { ToolLoopAgent } from 'ai'
import { createLanguageModel } from '../../src/agent/provider-factory'
import { buildAgentReasoningConfig } from '../../src/agent/reasoning-config'
import type { ResolvedAgentConfig } from '../../src/agent/types'

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

type Body = Record<string, unknown>

/** One turn with a server that refuses every body `isRefused` names. */
async function bodiesSent(
  config: Partial<ResolvedAgentConfig>,
  isRefused: (body: Body) => boolean,
  message: string,
  answer: string,
): Promise<Body[]> {
  const bodies: Body[] = []
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Body
    bodies.push(body)
    if (isRefused(body)) {
      return Response.json(
        { type: 'error', error: { type: 'invalid_request_error', message } },
        { status: 400 },
      )
    }
    return new Response(answer, {
      headers: { 'Content-Type': 'text/event-stream' },
    })
  }) as typeof fetch
  const full = {
    conversationId: 'conversation-1',
    apiKey: 'local-test-key',
    ...config,
  } as ResolvedAgentConfig
  const { model } = await createLanguageModel(full)
  const agent = new ToolLoopAgent({
    model,
    maxRetries: 0,
    ...buildAgentReasoningConfig(full),
  })
  const result = await agent.stream({ prompt: 'hello' })
  expect(await result.text).toBe('ok')
  return bodies
}

const CHAT_ANSWER =
  'data: {"id":"t","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'

const CLAUDE_ANSWER = [
  {
    type: 'message_start',
    message: {
      id: 'm',
      type: 'message',
      role: 'assistant',
      model: 'm',
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  },
  {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'text', text: '' },
  },
  {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text: 'ok' },
  },
  { type: 'content_block_stop', index: 0 },
  {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: 1 },
  },
  { type: 'message_stop' },
]
  .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  .join('')

describe('a model that refuses reasoning', () => {
  it('answers without the effort chosen for OpenRouter', async () => {
    const bodies = await bodiesSent(
      {
        provider: 'openrouter',
        model: 'some/model',
        baseUrl: 'http://127.0.0.1:1234/v1',
        reasoningEffort: 'high',
      },
      (body) => (body.reasoning as { effort?: string })?.effort !== undefined,
      "Unsupported parameter: 'reasoning'",
      CHAT_ANSWER,
    )
    expect(bodies.map((body) => body.reasoning)).toEqual([
      { effort: 'high' },
      {},
    ])
  })

  it('answers without what Roo asks a Claude model for by itself', async () => {
    const bodies = await bodiesSent(
      {
        provider: 'anthropic',
        model: 'claude-3-7-sonnet-latest',
        baseUrl: 'http://127.0.0.1:1234/v1',
      },
      (body) => body.thinking !== undefined,
      'This model does not support thinking.',
      CLAUDE_ANSWER,
    )
    expect(bodies.map((body) => body.thinking !== undefined)).toEqual([
      true,
      false,
    ])
  })
})
