import { afterEach, describe, expect, it } from 'bun:test'
import { ToolLoopAgent } from 'ai'
import { createLanguageModel } from '../../src/agent/provider-factory'
import { buildAgentReasoningConfig } from '../../src/agent/reasoning-config'
import type { ResolvedAgentConfig } from '../../src/agent/types'

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

/** Runs one turn the way the agent does and returns the body it sent. */
async function sentBody(
  overrides: Partial<ResolvedAgentConfig>,
): Promise<Record<string, unknown>> {
  const bodies: Record<string, unknown>[] = []
  globalThis.fetch = (async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)))
    return Response.json({ error: { message: 'stop' } }, { status: 404 })
  }) as typeof fetch
  const config: ResolvedAgentConfig = {
    conversationId: 'conversation-1',
    provider: 'openai-compatible',
    model: 'gpt-5.5',
    apiKey: 'local-test-key',
    baseUrl: 'http://127.0.0.1:1234/v1',
    reasoningEffort: 'high',
    ...overrides,
  }
  const { model } = await createLanguageModel(config)
  const agent = new ToolLoopAgent({
    model,
    maxRetries: 0,
    ...buildAgentReasoningConfig(config),
    onError: () => {},
  } as ConstructorParameters<typeof ToolLoopAgent>[0])
  const result = await agent.stream({ prompt: 'hello' })
  await result.consumeStream({ onError: () => {} })
  expect(bodies).toHaveLength(1)
  return bodies[0] ?? {}
}

describe('OpenAI-compatible reasoning effort', () => {
  it.each(['gpt-5.5', 'claude-opus-5-5', 'qwen3.8-flash'])(
    'sends the chosen effort for %s',
    async (model) => {
      expect((await sentBody({ model })).reasoning_effort).toBe('high')
    },
  )

  it('leaves the default to the server when no effort is set', async () => {
    const body = await sentBody({ reasoningEffort: undefined })
    expect(body.reasoning_effort).toBeUndefined()
  })
})

describe('OpenAI provider with a prefixed model name', () => {
  it.each(['openai/gpt-5.5', 'litellm/gpt-5.5', 'gpt-5.5'])(
    'sends the reasoning setting for %s',
    async (model) => {
      const body = await sentBody({ provider: 'openai', model })
      expect(body.reasoning).toEqual({ effort: 'high', summary: 'auto' })
    },
  )

  it('does not force reasoning for a prefixed non-reasoning model', async () => {
    const body = await sentBody({ provider: 'openai', model: 'openai/gpt-4o' })
    expect(body.reasoning).toBeUndefined()
  })
})

describe('a server that refuses the reasoning effort', () => {
  const LITELLM =
    "litellm.UnsupportedParamsError: openai does not support parameters: ['reasoning_effort'], for model=m."
  const answer = () =>
    new Response(
      'data: {"id":"x","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } },
    )

  type Body = Record<string, unknown>

  async function chatWith(
    refusal: (body: Body) => { status: number; message: string } | undefined,
    overrides: Partial<ResolvedAgentConfig> = {},
  ) {
    const bodies: Body[] = []
    globalThis.fetch = (async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      bodies.push(body)
      const refused = refusal(body)
      if (!refused) return answer()
      return Response.json(
        { error: { message: refused.message } },
        { status: refused.status },
      )
    }) as typeof fetch
    const config: ResolvedAgentConfig = {
      conversationId: 'conversation-1',
      provider: 'openai-compatible',
      model: 'm',
      baseUrl: 'http://127.0.0.1:1234/v1',
      reasoningEffort: 'high',
      ...overrides,
    }
    const { model } = await createLanguageModel(config)
    const say = async () => {
      let failure: unknown
      const agent = new ToolLoopAgent({
        model,
        maxRetries: 0,
        ...buildAgentReasoningConfig(config),
        onError: ({ error }: { error: unknown }) => {
          failure = error
        },
      } as ConstructorParameters<typeof ToolLoopAgent>[0])
      const result = await agent.stream({ prompt: 'hello' })
      let text = ''
      for await (const part of result.textStream) text += part
      return failure ?? text
    }
    return { bodies, say }
  }

  const efforts = (bodies: Body[]) =>
    bodies.map((body) => body.reasoning_effort)

  it.each([400, 422])(
    'answers without it and remembers that (%i)',
    async (status) => {
      const { bodies, say } = await chatWith((body) =>
        body.reasoning_effort ? { status, message: LITELLM } : undefined,
      )
      expect(await say()).toBe('ok')
      expect(await say()).toBe('ok')
      expect(efforts(bodies)).toStrictEqual(['high', undefined, undefined])
    },
  )

  it('leaves out the temperature too when that is refused as well', async () => {
    const { bodies, say } = await chatWith(
      (body) => {
        if (body.reasoning_effort) return { status: 400, message: LITELLM }
        if (body.temperature === undefined) return undefined
        return { status: 400, message: "'temperature' is not supported" }
      },
      { temperature: 0.7 },
    )
    expect(await say()).toBe('ok')
    expect(await say()).toBe('ok')
    expect(bodies).toHaveLength(4)
  })

  it('keeps the temperature when only the effort is refused', async () => {
    const { bodies, say } = await chatWith(
      (body) =>
        body.reasoning_effort ? { status: 400, message: LITELLM } : undefined,
      { temperature: 0.7 },
    )
    expect(await say()).toBe('ok')
    expect(bodies.map((body) => body.temperature)).toEqual([0.7, 0.7])
  })

  it('sends a prefixed OpenAI model no reasoning at all once it is refused', async () => {
    const { bodies, say } = await chatWith(
      (body) =>
        body.reasoning
          ? { status: 400, message: "Unknown parameter: 'reasoning'." }
          : { status: 404, message: 'stop' },
      { provider: 'openai', apiKey: 'fake-key', model: 'litellm/gpt-5.5' },
    )
    await say()
    expect(bodies.map((body) => body.reasoning)).toStrictEqual([
      { effort: 'high', summary: 'auto' },
      undefined,
    ])
  })

  it('shows the first refusal when leaving it out does not help', async () => {
    let requests = 0
    const { bodies, say } = await chatWith(() => {
      requests += 1
      if (requests > 2) return undefined
      return {
        status: 400,
        message: `Bad request ${requests}: reasoning_effort`,
      }
    })
    expect(String(await say())).toContain('Bad request 1')
    expect(await say()).toBe('ok')
    expect(efforts(bodies)).toStrictEqual(['high', undefined, 'high'])
  })

  it('does not repeat a request refused for another reason', async () => {
    for (const refusal of [
      { status: 400, message: 'Context too long' },
      { status: 429, message: 'Too many requests with reasoning_effort' },
    ]) {
      const { bodies, say } = await chatWith(() => refusal)
      expect(String(await say())).toContain(refusal.message)
      expect(bodies).toHaveLength(1)
    }
  })
})
