/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * What a conversation's saved history looks like after the awkward turns: a
 * retry, a stop, and a send from a different agent than the one that owns it.
 * The model path runs a real AI SDK agent over a scripted model; only the
 * MCP-backed session construction is replaced.
 */

import { beforeEach, describe, expect, it, mock } from 'bun:test'
import type { LanguageModelV3StreamPart } from '@ai-sdk/provider'
import { ToolLoopAgent, type UIMessage } from 'ai'
import { MockLanguageModelV3 } from 'ai/test'

type Script = () => LanguageModelV3StreamPart[]

let script: Script = () => reply('ok')
/** The config each agent session was built with, in order. */
const builtWith: Array<{ apiKey?: string; model?: string; provider?: string }> =
  []

mock.module('../../../src/agent/ai-sdk-agent', () => ({
  AiSdkAgent: {
    create: async (input: { resolvedConfig: (typeof builtWith)[number] }) => {
      builtWith.push(input.resolvedConfig)
      return {
        messages: [] as UIMessage[],
        toolNames: new Set<string>(),
        appendUserMessage(text: string, files: UIMessage['parts'] = []) {
          this.messages.push({
            id: crypto.randomUUID(),
            role: 'user',
            parts: [{ type: 'text', text }, ...files],
          })
        },
        dispose: async () => {},
        toolLoopAgent: new ToolLoopAgent({
          model: new MockLanguageModelV3({
            doStream: async () => {
              const parts = script()
              return {
                stream: new ReadableStream<LanguageModelV3StreamPart>({
                  start(controller) {
                    for (const part of parts) controller.enqueue(part)
                    controller.close()
                  },
                }),
              }
            },
          }),
          tools: {},
        }),
      }
    },
  },
}))

const { ChatService } = await import('../../../src/api/services/chat-service')
const { SessionStore } = await import('../../../src/agent/session-store')
const { finishGoal, setGoal } = await import('../../../src/agent/goals')
const { resolveForkAnchor } = await import(
  '../../../src/lib/conversations/conversation-store'
)

const AGENT_ID = '4a815af8-7555-4d65-b789-3be98f567a2d'

function reply(text: string): LanguageModelV3StreamPart[] {
  return [
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta: text },
    { type: 'text-end', id: 't' },
    {
      type: 'finish',
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: {
        inputTokens: {
          total: 1,
          noCache: 1,
          cacheRead: undefined,
          cacheWrite: undefined,
        },
        outputTokens: { total: 1, text: 1, reasoning: undefined },
      },
    },
  ]
}

function message(role: 'user' | 'assistant', text: string): UIMessage {
  return {
    id: crypto.randomUUID(),
    role,
    parts: [{ type: 'text', text }],
  }
}

function fixture() {
  // biome-ignore lint/suspicious/noExplicitAny: rows are inspected loosely
  const rows = new Map<string, any>()
  const service = new ChatService({
    sessionStore: new SessionStore(),
    browser: {
      resolveTabIds: async () => new Map<number, number>(),
      listPages: async () => [],
    } as never,
    browserMcp: {
      createLease: () => ({
        token: 'lease',
        updateBrowserContext: () => {},
        revoke: () => {},
      }),
    } as never,
    serverPort: 9100,
    acpAgentStore: {
      get: async () => ({
        id: AGENT_ID,
        name: 'Claude Code',
        type: 'claude',
        workingDirectory: '/tmp',
        createdAt: 1,
        updatedAt: 1,
      }),
    } as never,
    acpRuntime: {
      async stream(input: {
        messages: UIMessage[]
        onFinish?: (result: {
          messages: UIMessage[]
          isAborted: boolean
        }) => Promise<void>
        abortSignal: AbortSignal
      }) {
        const outcome = acpOutcome
        const answer = message('assistant', outcome.text ?? 'done')
        return new ReadableStream({
          async start(controller) {
            if (outcome.text !== undefined) {
              controller.enqueue({ type: 'text-start', id: 't' })
              controller.enqueue({
                type: 'text-delta',
                id: 't',
                delta: outcome.text,
              })
            }
            if (outcome.hold) {
              await new Promise<void>((resolve) =>
                input.abortSignal.addEventListener('abort', () => resolve()),
              )
            }
            await input.onFinish?.({
              messages: [
                ...input.messages,
                ...(outcome.text === undefined ? [] : [answer]),
              ],
              isAborted: outcome.hold === true,
            })
            try {
              if (outcome.error) {
                controller.enqueue({ type: 'error', errorText: outcome.error })
              }
              controller.close()
            } catch {
              // A Stop already cancelled this stream.
            }
          },
        })
      },
      warm: async () => {},
      close: async () => true,
    } as never,
    conversationStore: {
      get: async (id: string) => structuredClone(rows.get(id)) ?? null,
      save: async (input: { id: string }) => {
        rows.set(input.id, structuredClone(input))
        return input
      },
    } as never,
    memory: {
      retrieve: async () => undefined,
      learn: async () => {},
    } as never,
    runStates: {
      begin: async () => {},
      finish: async () => {},
      updateProgress: async () => {},
      delete: async () => {},
      get: async () => undefined,
    } as never,
  })
  const native = async (
    conversationId: string,
    text: string,
    extra: Record<string, unknown> = {},
  ) => {
    const response = await service.processMessage(
      {
        target: { type: 'browseros', providerId: 'p1' },
        providerId: 'p1',
        conversationId,
        message: text,
        provider: 'openai',
        model: 'gpt-5',
        apiKey: 'fake-key-1',
        memoryEnabled: false,
        isScheduledTask: false,
        ...extra,
      } as never,
      new AbortController().signal,
    )
    return response.text()
  }
  const acp = async (
    conversationId: string,
    text: string,
    extra: Record<string, unknown> = {},
  ) =>
    service.processMessage(
      {
        target: { type: 'claude', agentId: AGENT_ID },
        conversationId,
        message: text,
        memoryEnabled: false,
        isScheduledTask: false,
        ...extra,
      } as never,
      new AbortController().signal,
    )
  return { rows, service, native, acp }
}

let acpOutcome: { text?: string; error?: string; hold?: boolean } = {}

/** `role: text` for each saved message. */
function transcript(row: { messages: UIMessage[] } | undefined): string[] {
  return (row?.messages ?? []).map(
    (each) =>
      `${each.role}: ${each.parts
        .map((part) => (part.type === 'text' ? part.text : ''))
        .join('')}`,
  )
}

beforeEach(() => {
  script = () => reply('ok')
  acpOutcome = { text: 'done' }
  builtWith.length = 0
})

describe('replies of a model provider', () => {
  it('are saved with an id of their own', async () => {
    const f = fixture()
    const id = crypto.randomUUID()
    await f.native(id, 'one')
    await f.native(id, 'two')

    const ids = f.rows.get(id).messages.map((each: UIMessage) => each.id)
    expect(ids).not.toContain('')
    expect(new Set(ids).size).toBe(4)
    expect(transcript(f.rows.get(id))).toEqual([
      'user: one',
      'assistant: ok',
      'user: two',
      'assistant: ok',
    ])
  })

  it('stream the id they are saved under, so the panel knows the reply', async () => {
    const f = fixture()
    const id = crypto.randomUUID()
    const body = await f.native(id, 'one')
    expect(body).toContain(`"messageId":"${f.rows.get(id).messages.at(-1).id}"`)
  })

  it('are found again when a goal run shows several of them as one', async () => {
    const f = fixture()
    const id = crypto.randomUUID()
    const texts = ['first pass', 'second pass', 'all done']
    script = () => {
      const text = texts.shift() ?? ''
      if (texts.length === 0) finishGoal(id, 'complete')
      return reply(text)
    }
    setGoal(id, 'finish the report')
    const body = await f.native(id, 'go')

    const { messages } = f.rows.get(id)
    expect(messages).toHaveLength(6)
    const shownId = body.match(/"messageId":"([^"]+)"/)?.[1] ?? ''
    expect(shownId).toBe(messages[1].id)
    const last = resolveForkAnchor(messages, shownId, {
      role: 'assistant',
      text: 'first pass second pass all done',
      occurrence: 0,
    })
    expect(last).toBe(messages[5].id)
  })
})
