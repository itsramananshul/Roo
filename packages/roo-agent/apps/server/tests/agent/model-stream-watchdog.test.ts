/**
 * The native agent's model stream watchdog, driven through the real AI SDK
 * tool loop. A provider that accepts the request and then sends nothing used
 * to hold the turn (and the run) forever; the watchdog re-sends a silent
 * request and turns a mid-reply stall into an error the turn chain retries.
 * Tool time never counts as model silence.
 */

import { describe, expect, it } from 'bun:test'
import {
  APICallError,
  type LanguageModelV4CallOptions,
  type LanguageModelV4StreamPart,
} from '@ai-sdk/provider'
import {
  createAgentUIStream,
  stepCountIs,
  ToolLoopAgent,
  tool,
  type UIMessageChunk,
  wrapLanguageModel,
} from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import { z } from 'zod'
import { toChatErrorText } from '../../src/agent/chat-error'
import { modelStreamWatchdog } from '../../src/agent/model-stream-watchdog'
import { passingFailure } from '../../src/api/services/provider-outage'
import {
  chainTurnStreams,
  type TurnOutcome,
} from '../../src/api/services/turn-chain'

const STALL_MS = 200
const GUARD_MS = 4_000

const usage = {
  inputTokens: {
    total: 10,
    noCache: 10,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 5, text: undefined, reasoning: undefined },
}

type Part = LanguageModelV4StreamPart
type Script =
  | 'silent'
  | Part[]
  | { partial: Part[] }
  | { cutAfter: Part[] }
  | { ended: Part[] }

/** What a provider's stream fails with when the connection drops. */
const connectionLost = () =>
  new APICallError({
    message: 'Failed to process successful response',
    url: 'http://127.0.0.1/v1/chat/completions',
    requestBodyValues: {},
    statusCode: 200,
    cause: Object.assign(new TypeError('The socket was closed'), {
      code: 'ECONNRESET',
    }),
    isRetryable: true,
  })

const text = (value: string): Part[] => [
  { type: 'text-start', id: 't' },
  { type: 'text-delta', id: 't', delta: value },
  { type: 'text-end', id: 't' },
  { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage },
]

const toolCall: Part[] = [
  {
    type: 'tool-call',
    toolCallId: 'call-1',
    toolName: 'slow_tool',
    input: '{}',
  },
  {
    type: 'finish',
    finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
    usage,
  },
]

/** A model whose n-th request follows `scripts[n]`; silence honours abort. */
function scriptedModel(scripts: Script[]) {
  const calls: LanguageModelV4CallOptions[] = []
  const model = new MockLanguageModelV4({
    doStream: async (options: LanguageModelV4CallOptions) => {
      calls.push(options)
      const script = scripts[calls.length - 1] ?? 'silent'
      let first: Part[] = []
      if (Array.isArray(script)) first = script
      else if (script !== 'silent')
        first =
          'partial' in script
            ? script.partial
            : 'cutAfter' in script
              ? script.cutAfter
              : script.ended
      const cut = typeof script === 'object' && 'cutAfter' in script
      const ends =
        Array.isArray(script) ||
        (typeof script === 'object' && 'ended' in script)
      return {
        stream: new ReadableStream<Part>({
          // An error drops what is still queued, so it waits for the parts.
          pull(controller) {
            if (cut) controller.error(connectionLost())
          },
          start(controller) {
            controller.enqueue({ type: 'stream-start', warnings: [] })
            for (const part of first) controller.enqueue(part)
            if (ends) {
              controller.close()
              return
            }
            options.abortSignal?.addEventListener(
              'abort',
              () => controller.error(options.abortSignal?.reason),
              { once: true },
            )
          },
        }),
      }
    },
  })
  return { model, calls }
}

function agentOn(
  scripts: Script[],
  tools: ConstructorParameters<typeof ToolLoopAgent>[0]['tools'] = {},
) {
  const { model, calls } = scriptedModel(scripts)
  const agent = new ToolLoopAgent({
    model: wrapLanguageModel({
      model,
      middleware: modelStreamWatchdog({ stallMs: STALL_MS, retries: 1 }),
    }),
    tools,
    stopWhen: stepCountIs(5),
  })
  return { agent, calls }
}

async function runTurn(
  agent: ToolLoopAgent,
  abortSignal?: AbortSignal,
): Promise<UIMessageChunk[] | 'hung'> {
  const stream = await createAgentUIStream({
    agent,
    uiMessages: [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'go' }] },
    ],
    abortSignal,
    onError: (error: unknown) => toChatErrorText(error, { provider: 'test' }),
  })
  const chunks: UIMessageChunk[] = []
  const read = (async () => {
    for await (const chunk of stream) chunks.push(chunk as UIMessageChunk)
    return chunks
  })()
  return Promise.race([read, Bun.sleep(GUARD_MS).then(() => 'hung' as const)])
}

const textOf = (chunks: UIMessageChunk[]) =>
  chunks
    .filter((c) => c.type === 'text-delta')
    .map((c) => (c as { delta: string }).delta)
    .join('')

describe('model stream watchdog', () => {
  it('re-sends a request that stays silent before any output', async () => {
    const { agent, calls } = agentOn(['silent', text('hello')])
    const chunks = await runTurn(agent)
    expect(chunks).not.toBe('hung')
    if (chunks === 'hung') return
    expect(textOf(chunks)).toBe('hello')
    expect(chunks.some((c) => c.type === 'error')).toBe(false)
    expect(calls).toHaveLength(2)
  })

  it('ends a reply that stalls midway with an error the turn chain retries', async () => {
    const partial: Part[] = [
      { type: 'text-start', id: 't' },
      { type: 'text-delta', id: 't', delta: 'half' },
    ]
    const { agent, calls } = agentOn([{ partial }])
    const chunks = await runTurn(agent)
    expect(chunks).not.toBe('hung')
    if (chunks === 'hung') return
    expect(textOf(chunks)).toBe('half')
    const error = chunks.find((c) => c.type === 'error') as
      | { errorText: string }
      | undefined
    expect(error).toBeDefined()
    expect(error?.errorText).toContain('timed out')
    expect(passingFailure(error?.errorText ?? '')).toBeDefined()
    // Output was already shown, so it was not re-sent behind the user's back.
    expect(calls).toHaveLength(1)
  })

  it('gives up re-sending after the retries and reports the stall', async () => {
    const { agent, calls } = agentOn(['silent', 'silent', 'silent'])
    const chunks = await runTurn(agent)
    expect(chunks).not.toBe('hung')
    if (chunks === 'hung') return
    const error = chunks.find((c) => c.type === 'error') as
      | { errorText: string }
      | undefined
    expect(error?.errorText).toContain('did not answer')
    // The whole turn is not tried again: that would multiply the wait.
    expect(passingFailure(error?.errorText ?? '')).toBeUndefined()
    expect(calls).toHaveLength(2)
  })

  it.each([
    [
      'text',
      [
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: 'half' },
      ] as Part[],
      'half',
    ],
    [
      'tool call',
      [
        {
          type: 'tool-call',
          toolCallId: 'call-1',
          toolName: 'slow_tool',
          input: '{"a":',
        },
      ] as Part[],
      '',
    ],
  ])(
    'ends a reply whose stream closes after %s without a finish part with a transient error',
    async (_what, parts, shown) => {
      const { agent } = agentOn([{ ended: parts }], {
        slow_tool: tool({
          description: 'answers',
          inputSchema: z.object({}),
          execute: async () => 'ok',
        }),
      })
      const chunks = await runTurn(agent)
      expect(chunks).not.toBe('hung')
      if (chunks === 'hung') return
      expect(textOf(chunks)).toBe(shown)
      const error = chunks.find((c) => c.type === 'error') as
        | { errorText: string }
        | undefined
      expect(error).toBeDefined()
      expect(error?.errorText).toContain('without a finish reason')
      expect(passingFailure(error?.errorText ?? '')).toBeDefined()
    },
  )

  it('ends a reply whose synthetic finish has no raw reason with a transient error', async () => {
    const parts: Part[] = [
      { type: 'text-start', id: 't' },
      { type: 'text-delta', id: 't', delta: 'half' },
      {
        type: 'finish',
        finishReason: { unified: 'other', raw: undefined },
        usage,
      },
    ]
    const { agent } = agentOn([parts])
    const chunks = await runTurn(agent)
    expect(chunks).not.toBe('hung')
    if (chunks === 'hung') return
    expect(textOf(chunks)).toBe('half')
    const error = chunks.find((c) => c.type === 'error') as
      | { errorText: string }
      | undefined
    expect(error?.errorText).toContain('without a finish reason')
    expect(passingFailure(error?.errorText ?? '')).toBeDefined()
  })

  it('accepts a finish part whose provider gave a raw other reason', async () => {
    const parts: Part[] = [
      { type: 'text-start', id: 't' },
      { type: 'text-delta', id: 't', delta: 'done' },
      {
        type: 'finish',
        finishReason: { unified: 'other', raw: 'OTHER' },
        usage,
      },
    ]
    const { agent } = agentOn([parts])
    const chunks = await runTurn(agent)
    expect(chunks).not.toBe('hung')
    if (chunks === 'hung') return
    expect(textOf(chunks)).toBe('done')
    expect(chunks.some((c) => c.type === 'error')).toBe(false)
  })

  it('treats an openai-compatible stream without a finish reason as transient', () => {
    const errorText = toChatErrorText(
      new Error('Response stream ended without a finish reason.'),
      { provider: 'ollama' },
    )
    expect(passingFailure(errorText)).toBeDefined()
  })

  it.each([
    ['mid-reply', 'half'],
    ['before any text', ''],
  ])('reports a connection that drops %s', async (_when, shown) => {
    const cutAfter: Part[] = shown
      ? [
          { type: 'text-start', id: 't' },
          { type: 'text-delta', id: 't', delta: shown },
        ]
      : []
    const { agent } = agentOn([{ cutAfter }])
    const chunks = await runTurn(agent)
    expect(chunks).not.toBe('hung')
    if (chunks === 'hung') return
    expect(textOf(chunks)).toBe(shown)
    const error = chunks.find((c) => c.type === 'error') as
      | { errorText: string }
      | undefined
    expect(error?.errorText).toContain('connection_failed')
    expect(passingFailure(error?.errorText ?? '')).toBeDefined()
  })

  it.each([
    ['rate_limited', { message: 'Rate limit reached', code: 429 }],
    ['provider_unavailable', { message: 'Internal server error' }],
  ])('recognises %s reported inside a reply', async (code, error) => {
    const { agent } = agentOn([
      [
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: 'half' },
        { type: 'error', error },
      ],
    ])
    const chunks = await runTurn(agent)
    expect(chunks).not.toBe('hung')
    if (chunks === 'hung') return
    const chunk = chunks.find((c) => c.type === 'error') as
      | { errorText: string }
      | undefined
    expect(JSON.parse(chunk?.errorText ?? '{}').error?.code).toBe(code)
    expect(passingFailure(chunk?.errorText ?? '')).toBeDefined()
  })

  it('does not retry a turn that went on by itself after an error in the reply', async () => {
    const { agent, calls } = agentOn(
      [
        [
          // A tool call cut off halfway: the agent gets it back as invalid.
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'slow_tool',
            input: '{"a":',
          },
          { type: 'error', error: { message: 'Slow down', code: 429 } },
          {
            type: 'finish',
            finishReason: { unified: 'error', raw: undefined },
            usage,
          },
        ],
        text('done'),
      ],
      {
        slow_tool: tool({
          description: 'answers',
          inputSchema: z.object({}),
          execute: async () => 'ok',
        }),
      },
    )
    const turn = await runTurn(agent)
    expect(turn).not.toBe('hung')
    if (turn === 'hung') return
    const outcomes: TurnOutcome[] = []
    const run = chainTurnStreams(
      new ReadableStream<UIMessageChunk>({
        start(controller) {
          for (const chunk of turn) controller.enqueue(chunk)
          controller.close()
        },
      }),
      (outcome) => {
        outcomes.push(outcome)
        return undefined
      },
      String,
      { holdError: (text) => passingFailure(text) !== undefined },
    )
    const chunks: UIMessageChunk[] = []
    for await (const chunk of run) chunks.push(chunk)
    expect(textOf(chunks)).toBe('done')
    expect(calls).toHaveLength(2)
    // The agent already recovered: no error card and nothing to retry.
    expect(outcomes).toEqual([{ produced: true, errored: false }])
    expect(chunks.some((c) => c.type === 'error')).toBe(false)
  })

  it('does not count a long tool call as model silence', async () => {
    const { agent, calls } = agentOn([toolCall, text('done')], {
      slow_tool: tool({
        description: 'takes a while',
        inputSchema: z.object({}),
        execute: async () => {
          await Bun.sleep(STALL_MS * 4)
          return 'ok'
        },
      }),
    })
    const chunks = await runTurn(agent)
    expect(chunks).not.toBe('hung')
    if (chunks === 'hung') return
    expect(chunks.some((c) => c.type === 'error')).toBe(false)
    expect(chunks.some((c) => c.type === 'tool-output-available')).toBe(true)
    expect(textOf(chunks)).toBe('done')
    expect(calls).toHaveLength(2)
  })

  it('lets Stop end a silent request at once', async () => {
    const { model, calls } = scriptedModel(['silent'])
    const agent = new ToolLoopAgent({
      model: wrapLanguageModel({
        model,
        middleware: modelStreamWatchdog({ stallMs: 60_000 }),
      }),
    })
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 100)
    const started = Date.now()
    const chunks = await runTurn(agent, controller.signal)
    expect(chunks).not.toBe('hung')
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(calls).toHaveLength(1)
  })
})

describe('model stream watchdog after the computer slept', () => {
  /** An agent whose requests may be silent for ten minutes, and its clock. */
  function sleeper(scripts: Script[]) {
    const { model, calls } = scriptedModel(scripts)
    let time = 0
    const agent = new ToolLoopAgent({
      model: wrapLanguageModel({
        model,
        middleware: modelStreamWatchdog({
          retries: 0,
          clock: { now: () => time, checkEveryMs: 20 },
        }),
      }),
    })
    const pass = (ms: number) => {
      time += ms
    }
    return { agent, calls, pass }
  }
  const HOUR = 60 * 60_000

  it('sends a waiting request again at once, after every sleep', async () => {
    const { agent, calls, pass } = sleeper(['silent', 'silent', text('hi')])
    const turn = runTurn(agent)
    await Bun.sleep(100)
    expect(calls).toHaveLength(1)
    pass(HOUR)
    await Bun.sleep(100)
    expect(calls).toHaveLength(2)
    expect(calls[0]?.abortSignal?.aborted).toBe(true)
    pass(HOUR)
    expect(textOf((await turn) as UIMessageChunk[])).toBe('hi')
    expect(calls).toHaveLength(3)
  })

  it('has the turn chain go on with a reply that had begun', async () => {
    const { agent, calls, pass } = sleeper([
      { partial: [text('')[0] as Part, text('Half')[1] as Part] },
    ])
    const turn = runTurn(agent)
    await Bun.sleep(100)
    pass(HOUR)
    const error = ((await turn) as UIMessageChunk[]).find(
      (chunk) => chunk.type === 'error',
    )
    expect(passingFailure((error as { errorText: string }).errorText)).toEqual({
      retryAfterSeconds: undefined,
      isUnreachable: false,
    })
    expect(calls).toHaveLength(1)
  })

  it('leaves a request alone while the computer is only slow', async () => {
    const { agent, calls, pass } = sleeper(['silent'])
    const controller = new AbortController()
    const turn = runTurn(agent, controller.signal)
    for (let step = 0; step < 5; step++) {
      await Bun.sleep(20)
      pass(20_000)
    }
    expect(calls).toHaveLength(1)
    controller.abort()
    await turn
  })
})
