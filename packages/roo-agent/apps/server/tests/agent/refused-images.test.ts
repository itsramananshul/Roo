/**
 * A provider that refuses a screenshot used to fail the turn and, because
 * images are sent again with every request, every later message of the chat.
 * Driven through the real AI SDK tool loop with a scripted model.
 */

import { describe, expect, it } from 'bun:test'
import type {
  LanguageModelV4CallOptions,
  LanguageModelV4StreamPart,
} from '@ai-sdk/provider'
import {
  APICallError,
  type ModelMessage,
  ToolLoopAgent,
  wrapLanguageModel,
} from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import { normalizeMessagesForModel } from '../../src/agent/message-normalization'
import { leaveOutRefusedImages } from '../../src/agent/refused-images'

const TOO_LARGE = Buffer.from('too large').toString('base64')
const FINE = Buffer.from('fine').toString('base64')

const reply: LanguageModelV4StreamPart[] = [
  { type: 'text-start', id: 't' },
  { type: 'text-delta', id: 't', delta: 'done' },
  { type: 'text-end', id: 't' },
  {
    type: 'finish',
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: {
      inputTokens: {
        total: 10,
        noCache: 10,
        cacheRead: undefined,
        cacheWrite: undefined,
      },
      outputTokens: { total: 5, text: undefined, reasoning: undefined },
    },
  },
]

function refusal(message: string, statusCode = 400): APICallError {
  return new APICallError({
    message,
    url: 'https://provider.test',
    requestBodyValues: {},
    statusCode,
    isRetryable: false,
  })
}

/** An agent on a provider that answers unless `refuse` finds an error. */
function agentOn(refuse: (prompt: string) => APICallError | undefined) {
  const prompts: string[] = []
  const model = new MockLanguageModelV4({
    doStream: async ({ prompt }: LanguageModelV4CallOptions) => {
      const sent = JSON.stringify(prompt)
      prompts.push(sent)
      const error = refuse(sent)
      if (error) throw error
      return {
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          start(controller) {
            for (const part of reply) controller.enqueue(part)
            controller.close()
          },
        }),
      }
    },
  })
  const agent = new ToolLoopAgent({
    model: wrapLanguageModel({ model, middleware: leaveOutRefusedImages() }),
  })
  const send = async (messages: ModelMessage[]) => {
    const errors: unknown[] = []
    const result = await agent.stream({ messages })
    let text = ''
    for await (const part of result.fullStream) {
      if (part.type === 'error') errors.push(part.error)
      if (part.type === 'text-delta') text += part.text
    }
    return { text, errors }
  }
  return { send, prompts }
}

const refuseLarge = (prompt: string) =>
  prompt.includes(TOO_LARGE)
    ? refusal('image dimensions exceed max allowed size: 8000 pixels')
    : undefined

function screenshot(id: string, data: string): ModelMessage[] {
  return [
    {
      role: 'assistant',
      content: [
        {
          type: 'tool-call',
          toolCallId: id,
          toolName: 'screenshot',
          input: {},
        },
      ],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: id,
          toolName: 'screenshot',
          output: {
            type: 'content',
            value: [
              {
                type: 'file',
                mediaType: 'image/png',
                data: { type: 'data', data },
              },
            ],
          },
        },
      ],
    },
  ]
}

const ask = (text: string): ModelMessage => ({ role: 'user', content: text })

describe('images the model provider refuses', () => {
  it('goes on without the refused screenshot, also in later messages', async () => {
    const { send, prompts } = agentOn(refuseLarge)
    const chat = [
      ask('take a full page screenshot'),
      ...screenshot('a', TOO_LARGE),
    ]

    expect(await send(chat)).toEqual({ text: 'done', errors: [] })
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain('Image left out')

    // It is known now, so the next message is not refused first.
    const next: ModelMessage[] = [
      ...chat,
      { role: 'assistant', content: 'done' },
      ask('hello'),
    ]
    expect(await send(next)).toEqual({ text: 'done', errors: [] })
    expect(prompts).toHaveLength(3)
  })

  it('does so where images follow the tool result in a user message', async () => {
    const { send, prompts } = agentOn(refuseLarge)
    const chat = normalizeMessagesForModel(
      [ask('take a screenshot'), ...screenshot('a', TOO_LARGE)],
      { supportsImages: true, supportsMediaInToolResults: false },
    )

    expect(await send(chat)).toEqual({ text: 'done', errors: [] })
    expect(prompts).toHaveLength(2)
  })

  it('keeps the newest image when there were too many', async () => {
    const { send, prompts } = agentOn((prompt) =>
      prompt.includes(TOO_LARGE) && prompt.includes(FINE)
        ? refusal('too many images')
        : undefined,
    )

    const { errors } = await send([
      ask('look'),
      ...screenshot('a', TOO_LARGE),
      ...screenshot('b', FINE),
    ])

    expect(errors).toEqual([])
    expect(prompts.at(-1)).toContain(FINE)
  })

  it('reports a refused image of the user and other errors as before', async () => {
    const attached = agentOn(refuseLarge)
    const own = await attached.send([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'what is this?' },
          { type: 'image', image: TOO_LARGE, mediaType: 'image/png' },
        ],
      },
    ])
    expect(own.errors).toHaveLength(1)
    expect(attached.prompts).toHaveLength(1)

    const signedOut = agentOn(() => refusal('invalid api key', 401))
    const other = await signedOut.send([
      ask('look'),
      ...screenshot('a', TOO_LARGE),
    ])
    expect(other.errors).toHaveLength(1)
    expect(signedOut.prompts).toHaveLength(1)
  })
})
