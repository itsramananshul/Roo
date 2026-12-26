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
import { createUIMessageStream, ToolLoopAgent, type UIMessage } from 'ai'
import { MockLanguageModelV3 } from 'ai/test'
import {
  AcpAgentSessionBusyError,
  type AcpAgentStreamInput,
} from '../../../src/lib/agents/acp/acp-agent-runtime'

type Script = () => LanguageModelV3StreamPart[]

let script: Script = () => reply('ok')
/** Makes a model provider's turn fail while it is being set up. */
let cannotStart = false
/** What the model was sent for each reply, in order. */
const prompts: string[] = []
/** The config each agent session was built with, in order. */
const builtWith: Array<{ apiKey?: string; model?: string; provider?: string }> =
  []

mock.module('../../../src/agent/ai-sdk-agent', () => ({
  AiSdkAgent: {
    create: async (input: { resolvedConfig: (typeof builtWith)[number] }) => {
      builtWith.push(input.resolvedConfig)
      const toolLoopAgent = new ToolLoopAgent({
        model: new MockLanguageModelV3({
          doStream: async ({ prompt }) => {
            prompts.push(JSON.stringify(prompt))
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
      })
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
        get toolLoopAgent() {
          if (cannotStart) throw new Error('cannot start')
          return toolLoopAgent
        },
      }
    },
  },
}))

const { ChatService } = await import('../../../src/api/services/chat-service')
const { SessionStore } = await import('../../../src/agent/session-store')
const { ConversationRuns } = await import(
  '../../../src/api/services/conversation-runs'
)
const { finishGoal, GOAL_CONTINUE_MESSAGE, setGoal } = await import(
  '../../../src/agent/goals'
)
const { resolveForkAnchor } = await import(
  '../../../src/lib/conversations/conversation-store'
)

const AGENT_ID = '4a815af8-7555-4d65-b789-3be98f567a2d'
const onOtherAgent = {
  target: {
    type: 'claude',
    agentId: 'bbbbbbbb-7555-4d65-b789-3be98f567a2d',
  },
}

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

/** A running server. Give it the rows of another one to restart that one. */
// biome-ignore lint/suspicious/noExplicitAny: rows are inspected loosely
function fixture(rows = new Map<string, any>()) {
  const runs = new ConversationRuns()
  const service = new ChatService({
    sessionStore: new SessionStore(),
    conversationRuns: runs,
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
      get: async (id: string) =>
        deletedAgents.has(id)
          ? null
          : {
              id,
              name: 'Claude Code',
              type: 'claude',
              workingDirectory: '/tmp',
              createdAt: 1,
              updatedAt: 1,
            },
    } as never,
    acpRuntime: {
      // Finishes the way AcpAgentRuntime does: over the real SDK stream, which
      // always reports a reply, even one with nothing in it.
      async stream(input: AcpAgentStreamInput) {
        const outcome = acpOutcome
        acpPrompts.push(JSON.stringify(input.messages))
        if (outcome.busy) throw new AcpAgentSessionBusyError()
        if (outcome.starting) {
          await new Promise((_, reject) =>
            input.abortSignal?.addEventListener('abort', () =>
              reject(new DOMException('stopped', 'AbortError')),
            ),
          )
        }
        const id = crypto.randomUUID()
        return createUIMessageStream<UIMessage>({
          originalMessages: input.messages,
          generateId: () => id,
          execute: async ({ writer }) => {
            writer.write({ type: 'start', messageId: id })
            writer.write({ type: 'start-step' })
            if (outcome.text !== undefined) {
              writer.write({ type: 'text-start', id: 't' })
              writer.write({ type: 'text-delta', id: 't', delta: outcome.text })
            }
            if (outcome.hold) {
              await new Promise<void>((resolve) =>
                input.abortSignal?.addEventListener('abort', () => resolve()),
              )
              writer.write({ type: 'abort' })
              return
            }
            if (outcome.text !== undefined) {
              writer.write({ type: 'text-end', id: 't' })
            }
            if (outcome.error) {
              writer.write({ type: 'error', errorText: outcome.error })
            }
          },
          onFinish: async ({ messages, isAborted }) => {
            await input.onFinish?.({ messages, isAborted })
          },
        })
      },
      warm: async () => {},
      close: async () => true,
    } as never,
    conversationStore: {
      get: async (id: string) => {
        if (readFails) throw new Error('database is locked')
        return structuredClone(rows.get(id)) ?? null
      },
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
  return { rows, runs, service, native, acp }
}

/** What a CLI agent was sent for each turn, in order. */
const acpPrompts: string[] = []
const deletedAgents = new Set<string>()
/** Makes reading a saved conversation fail. */
let readFails = false
let acpOutcome: {
  text?: string
  error?: string
  hold?: boolean
  /** The CLI is still winding down and refuses the turn. */
  busy?: boolean
  /** The CLI hangs while it starts, until the run is stopped. */
  starting?: boolean
} = {}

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
  prompts.length = 0
  acpPrompts.length = 0
  deletedAgents.clear()
  readFails = false
  cannotStart = false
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

describe('a conversation sent to from another agent', () => {
  it('keeps the CLI agent history when a model provider answers in it', async () => {
    const f = fixture()
    const id = crypto.randomUUID()
    f.rows.set(id, {
      id,
      targetType: 'claude',
      agentId: AGENT_ID,
      messages: [message('user', 'plan my trip'), message('assistant', 'Plan')],
    })

    await f.native(id, 'and the hotel?')
    await f.native(id, 'thanks')

    expect(transcript(f.rows.get(id))).toEqual([
      'user: plan my trip',
      'assistant: Plan',
      'user: and the hotel?',
      'assistant: ok',
      'user: thanks',
      'assistant: ok',
    ])
  })

  it('keeps the model provider history when a CLI agent answers in it', async () => {
    const f = fixture()
    const id = crypto.randomUUID()
    f.rows.set(id, {
      id,
      targetType: 'browseros',
      messages: [message('user', 'plan my trip'), message('assistant', 'Plan')],
    })

    await (await f.acp(id, 'and the hotel?')).text()

    expect(transcript(f.rows.get(id))).toEqual([
      'user: plan my trip',
      'assistant: Plan',
      'user: and the hotel?',
      'assistant: done',
    ])
  })
})

/** A Claude Code chat in which it read a file. */
function claudeRow(id: string) {
  return {
    id,
    targetType: 'claude',
    agentId: AGENT_ID,
    messages: [
      message('user', 'read my notes'),
      {
        id: 'claude-reply',
        role: 'assistant',
        parts: [
          { type: 'step-start' },
          {
            type: 'dynamic-tool',
            toolName: 'Read /tmp/my notes.txt',
            toolCallId: 'toolu_1',
            state: 'output-available',
            input: { path: '/tmp/my notes.txt' },
            output: 'milk',
            providerExecuted: true,
          },
          { type: 'text', text: 'Milk' },
        ],
      },
    ],
  }
}

describe('a conversation continued on another agent and opened again', () => {
  it('sends the model provider only its own part and still shows all', async () => {
    const f = fixture()
    const id = crypto.randomUUID()
    f.rows.set(id, claudeRow(id))

    await f.native(id, 'and the eggs?')
    await f.service.deleteSession(id)
    await f.native(id, 'thanks')

    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain('and the eggs?')
    expect(prompts[1]).not.toContain('toolu_1')
    expect(prompts[1]).not.toContain('read my notes')
    const all = [
      'user: read my notes',
      'assistant: Milk',
      'user: and the eggs?',
      'assistant: ok',
      'user: thanks',
      'assistant: ok',
    ]
    expect(transcript(f.rows.get(id))).toEqual(all)
    expect(transcript(await f.service.getRunSnapshot(id))).toEqual(all)
    expect(f.rows.get(id).messages[1].parts).toHaveLength(3)
  })

  it('gives the first agent its own part back', async () => {
    const f = fixture()
    const id = crypto.randomUUID()
    await f.native(id, 'one')
    await (await f.acp(id, 'two')).text()
    await f.service.deleteSession(id)
    await f.native(id, 'three')

    expect(prompts.at(-1)).toContain('one')
    expect(prompts.at(-1)).not.toContain('two')
    expect(transcript(f.rows.get(id))).toEqual([
      'user: one',
      'assistant: ok',
      'user: two',
      'assistant: done',
      'user: three',
      'assistant: ok',
    ])
  })
})

describe('a conversation whose agent was deleted', () => {
  const said = [
    'user: read my notes',
    'assistant: Milk',
    'user: and the eggs?',
    'assistant: ok',
    'user: thanks',
    'assistant: ok',
  ]

  it('is continued by a model that knows what was said', async () => {
    const f = fixture()
    const id = crypto.randomUUID()
    f.rows.set(id, claudeRow(id))
    deletedAgents.add(AGENT_ID)

    await f.native(id, 'and the eggs?')
    await f.service.deleteSession(id)
    await f.native(id, 'thanks')

    expect(prompts).toHaveLength(2)
    for (const prompt of prompts) {
      expect(prompt).toContain('User: read my notes')
      expect(prompt).toContain('Assistant: Milk')
      // The old agent's tool calls would make a model provider refuse.
      expect(prompt).not.toContain('toolu_1')
    }
    // Every message stays as it was, with its tools, and none is added.
    expect(transcript(f.rows.get(id))).toEqual(said)
    expect(f.rows.get(id).messages[1].parts).toHaveLength(3)
    expect(transcript(await f.service.getRunSnapshot(id))).toEqual(said)
  })

  it('is continued by another agent that knows what was said', async () => {
    const f = fixture()
    const id = crypto.randomUUID()
    f.rows.set(id, { ...claudeRow(id), agentId: 'deleted-agent' })
    deletedAgents.add('deleted-agent')
    acpOutcome = { text: 'ok' }

    await (await f.acp(id, 'and the eggs?')).text()
    await (await f.acp(id, 'thanks')).text()

    expect(acpPrompts[0]).toContain('User: read my notes')
    expect(acpPrompts[0]).toContain('Assistant: Milk')
    expect(acpPrompts[0]).not.toContain('toolu_1')
    expect(transcript(f.rows.get(id))).toEqual(said)
    expect(f.rows.get(id).messages[1].parts).toHaveLength(3)
  })

  async function stopWithWaitingMessage(
    f: ReturnType<typeof fixture>,
    id: string,
  ) {
    acpOutcome = { text: 'Table booked, now the', hold: true }
    const response = await f.acp(id, 'book a table and a taxi')
    await Bun.sleep(20)
    await f.service.steer(id, 'for four')
    await f.service.stopAgentRuns(AGENT_ID)
    await response.text().catch(() => '')
    await Bun.sleep(20)
  }

  /** The agent is deleted while a message still waits under "Up next". */
  async function deletedWithWaitingMessage() {
    const f = fixture()
    const id = crypto.randomUUID()
    await stopWithWaitingMessage(f, id)
    deletedAgents.add(AGENT_ID)
    acpOutcome = { text: 'ok' }
    return { f, id }
  }
  const waitingSaved = [
    'user: book a table and a taxi',
    'assistant: Table booked, now the',
    'user: for four',
    'user: go on',
    'assistant: ok',
  ]
  const expectToldOnceAsNotDelivered = (prompt: string | undefined) => {
    expect(prompt).toContain('User: book a table and a taxi')
    expect(prompt?.split('for four')).toHaveLength(2)
    expect(prompt).toMatch(/\[Not delivered:[^\]]*\]\\nfor four/)
  }

  for (const restarted of [false, true]) {
    const when = restarted ? ' after a restart' : ''

    it(`tells another agent once about a message that was still waiting${when}`, async () => {
      const { f, id } = await deletedWithWaitingMessage()
      const next = restarted ? fixture(f.rows) : f

      await (await next.acp(id, 'go on', onOtherAgent)).text()

      expectToldOnceAsNotDelivered(acpPrompts.at(-1))
      expect(transcript(next.rows.get(id))).toEqual(waitingSaved)
    })

    it(`tells a model once about a message that was still waiting${when}`, async () => {
      const { f, id } = await deletedWithWaitingMessage()
      const next = restarted ? fixture(f.rows) : f

      await next.native(id, 'go on')
      expectToldOnceAsNotDelivered(prompts.at(-1))
      expect(transcript(next.rows.get(id))).toEqual(waitingSaved)

      await next.native(id, 'thanks')
      expectToldOnceAsNotDelivered(prompts.at(-1))
    })
  }

  // A CLI agent that is still running is sent only the newest message.
  const newest = () =>
    JSON.stringify((JSON.parse(acpPrompts.at(-1) ?? '[]') as unknown[]).at(-1))

  it('tells an agent that was in the chat before about a waiting message', async () => {
    const f = fixture()
    const id = crypto.randomUUID()
    await (await f.acp(id, 'hello', onOtherAgent)).text()
    await stopWithWaitingMessage(f, id)
    deletedAgents.add(AGENT_ID)

    // Refused, so it was not told yet.
    acpOutcome = { busy: true }
    await f.acp(id, 'go on', onOtherAgent).catch(() => undefined)
    acpOutcome = { text: 'ok' }
    await (await f.acp(id, 'go on', onOtherAgent)).text()
    expectToldOnceAsNotDelivered(newest())
    expectToldOnceAsNotDelivered(acpPrompts.at(-1))
    expect(newest().indexOf('for four')).toBeLessThan(newest().indexOf('go on'))

    await (await f.acp(id, 'thanks', onOtherAgent)).text()
    expect(newest()).not.toContain('for four')
    expect(transcript(f.rows.get(id))).toEqual([
      'user: hello',
      'assistant: done',
      ...waitingSaved,
      'user: thanks',
      'assistant: ok',
    ])
  })

  it('tells the stopped agent itself about a waiting message', async () => {
    const f = fixture()
    const id = crypto.randomUUID()
    await stopWithWaitingMessage(f, id)

    acpOutcome = { text: 'ok' }
    await (await f.acp(id, 'go on')).text()
    expect(newest()).toMatch(/\[Not delivered:[^\]]*\]\\nfor four/)
    expect(newest()).not.toContain('Earlier in this chat')
    expect(acpPrompts.at(-1)?.split('for four')).toHaveLength(2)
  })

  it('does not pass on what Roo wrote itself as words of the user', async () => {
    const f = fixture()
    const id = crypto.randomUUID()
    const note = (text: string, metadata: Record<string, unknown>) => ({
      ...message('user', text),
      metadata,
    })
    f.rows.set(id, {
      id,
      targetType: 'claude',
      agentId: AGENT_ID,
      messages: [
        message('user', 'plan the trip'),
        message('assistant', 'Flights found'),
        message('user', GOAL_CONTINUE_MESSAGE),
        message('assistant', 'Hotel found'),
        message('user', `near the beach\n\n${GOAL_CONTINUE_MESSAGE}`),
        message('assistant', 'Beach hotel found'),
        note('[Roo restarted while you were working]', {
          runResumed: true,
          request: 'and a car',
        }),
        message('assistant', 'Car found'),
        note('[Roo restarted while you were working]', { runResumed: true }),
        note('Your previous reply was cut off', { turnContinued: true }),
        message('assistant', 'All done'),
      ],
    })
    deletedAgents.add(AGENT_ID)

    await f.native(id, 'thanks')

    const told = (JSON.parse(prompts[0] ?? '[]') as { content: unknown }[])
      .map((each) => JSON.stringify(each.content))
      .join('')
    expect(told).toContain(
      [
        'User: plan the trip',
        'Assistant: Flights found',
        'Assistant: Hotel found',
        'User: near the beach',
        'Assistant: Beach hotel found',
        'User: and a car',
        'Assistant: Car found',
        'Assistant: All done',
      ].join('\\n\\n'),
    )
  })

  it('tells a model that comes back what was said in the order it was said', async () => {
    const f = fixture()
    const id = crypto.randomUUID()
    script = () => reply('model one')
    await f.native(id, 'first')
    acpOutcome = { text: 'agent two' }
    await (await f.acp(id, 'second')).text()
    deletedAgents.add(AGENT_ID)
    script = () => reply('model three')
    await f.native(id, 'third')
    await f.native(id, 'fourth')

    for (const [prompt, words] of [
      [prompts[1], ['first', 'model one', 'second', 'agent two', 'third']],
      [
        prompts[2],
        [
          'first',
          'model one',
          'second',
          'agent two',
          'third',
          'model three',
          'fourth',
        ],
      ],
    ] as const) {
      const places = words.map((word) => prompt?.indexOf(word) ?? -1)
      expect(places).not.toContain(-1)
      expect(places).toEqual([...places].sort((a, b) => a - b))
      // Each part once.
      expect(prompt?.split('agent two')).toHaveLength(2)
    }
  })

  it('does not say that the other one is gone, which it cannot know', async () => {
    const f = fixture()
    const id = crypto.randomUUID()
    await f.native(id, 'first')
    await (await f.acp(id, 'second')).text()

    expect(acpPrompts[0]).toContain('User: first')
    expect(acpPrompts[0]).not.toContain('no longer available')
  })
})

describe('a saved conversation that cannot be read', () => {
  it('is not overwritten, and gets the turn once it can be read', async () => {
    const f = fixture()
    const id = crypto.randomUUID()
    f.rows.set(id, claudeRow(id))
    f.rows.get(id).agentId = 'another-agent'

    readFails = true
    await (await f.acp(id, 'and the eggs?')).text()
    expect(transcript(f.rows.get(id))).toEqual([
      'user: read my notes',
      'assistant: Milk',
    ])

    readFails = false
    await (await f.acp(id, 'thanks')).text()
    expect(transcript(f.rows.get(id))).toEqual([
      'user: read my notes',
      'assistant: Milk',
      'user: and the eggs?',
      'assistant: done',
      'user: thanks',
      'assistant: done',
    ])
  })

  it('keeps its older turns when the same agent continues it', async () => {
    const f = fixture()
    const id = crypto.randomUUID()
    f.rows.set(id, claudeRow(id))

    readFails = true
    await (await f.acp(id, 'and the eggs?')).text()
    readFails = false
    await (await f.acp(id, 'thanks')).text()

    expect(transcript(f.rows.get(id))).toEqual([
      'user: read my notes',
      'assistant: Milk',
      'user: and the eggs?',
      'assistant: done',
      'user: thanks',
      'assistant: done',
    ])
  })

  it('keeps its older turns when a model provider continues it', async () => {
    const f = fixture()
    const id = crypto.randomUUID()
    f.rows.set(id, {
      id,
      targetType: 'browseros',
      messages: [message('user', 'plan my trip'), message('assistant', 'Plan')],
    })

    readFails = true
    await f.native(id, 'and the hotel?').catch(() => '')
    readFails = false
    await f.native(id, 'thanks')

    expect(transcript(f.rows.get(id))).toEqual([
      'user: plan my trip',
      'assistant: Plan',
      'user: thanks',
      'assistant: ok',
    ])
  })
})

describe('a conversation passed back and forth between agents', () => {
  it('keeps every turn once and in order, on disk and in the panel', async () => {
    const f = fixture()
    const id = crypto.randomUUID()
    await f.native(id, 'one')
    await (await f.acp(id, 'two')).text()
    await f.native(id, 'three')
    await (await f.acp(id, 'four')).text()

    const expected = [
      'user: one',
      'assistant: ok',
      'user: two',
      'assistant: done',
      'user: three',
      'assistant: ok',
      'user: four',
      'assistant: done',
    ]
    expect(transcript(f.rows.get(id))).toEqual(expected)
    const snapshot = await f.service.getRunSnapshot(id)
    expect(transcript(snapshot)).toEqual(expected)
  })
})

describe('a CLI agent turn that failed before any reply', () => {
  it('saves the message without a blank reply', async () => {
    const f = fixture()
    const id = crypto.randomUUID()
    acpOutcome = { error: 'boom' }
    await (await f.acp(id, 'book a table')).text()

    expect(transcript(f.rows.get(id))).toEqual(['user: book a table'])
    expect(transcript(await f.service.getRunSnapshot(id))).toEqual([
      'user: book a table',
    ])

    acpOutcome = { text: 'done' }
    await (await f.acp(id, 'try again')).text()
    acpOutcome = { error: 'boom' }
    await (await f.acp(id, 'for four')).text()
    expect(transcript(f.rows.get(id))).toEqual([
      'user: book a table',
      'user: try again',
      'assistant: done',
      'user: for four',
    ])
  })

  it('saves a message that was still waiting for the agent', async () => {
    const f = fixture()
    const id = crypto.randomUUID()
    acpOutcome = { hold: true }
    const response = await f.acp(id, 'book a table')
    await Bun.sleep(20)
    expect(await f.service.steer(id, 'for four')).toBe(true)
    await f.service.stop(id)
    await response.text().catch(() => '')
    await Bun.sleep(20)

    expect(transcript(f.rows.get(id))).toEqual([
      'user: book a table',
      'user: for four',
    ])
  })
})

describe('deleting the agent that is working', () => {
  it('stops its runs, keeps what it said, and leaves the others alone', async () => {
    const f = fixture()
    const [own, other] = [crypto.randomUUID(), crypto.randomUUID()]
    acpOutcome = { text: 'Table booked, now the', hold: true }
    const response = await f.acp(own, 'book a table and a taxi')
    await f.runs.start({
      conversationId: other,
      messages: [],
      createStream: () => new ReadableStream({ start() {} }),
    })
    await Bun.sleep(20)
    expect(f.service.runningAgentIds()).toEqual([AGENT_ID])
    expect(await f.service.steer(own, 'for four')).toBe(true)

    await f.service.stopAgentRuns('another-agent')
    expect(f.service.runningAgentIds()).toEqual([AGENT_ID])
    await f.service.stopAgentRuns(AGENT_ID)
    await response.text().catch(() => '')
    await Bun.sleep(20)

    expect(f.service.runningAgentIds()).toEqual([])
    expect(f.service.runningConversationIds()).toEqual([other])
    expect(transcript(f.rows.get(own))).toEqual([
      'user: book a table and a taxi',
      'assistant: Table booked, now the',
      'user: for four',
    ])
  })
})

describe('deleting an agent that is still starting', () => {
  // Off until every message is saved the moment it is sent, which is a change
  // of its own. Today a message is saved only once the agent has started.
  it.skip('keeps the message that was sent to it', async () => {
    const f = fixture()
    const id = crypto.randomUUID()
    acpOutcome = { starting: true }
    const response = f.acp(id, 'book a table').catch(() => undefined)
    await Bun.sleep(20)
    deletedAgents.add(AGENT_ID)
    await f.service.stopAgentRuns(AGENT_ID)
    await (await response)?.text().catch(() => '')
    await Bun.sleep(20)

    expect(transcript(f.rows.get(id))).toEqual(['user: book a table'])
  })
})

describe('the state of a run', () => {
  it('names the agent it ran on, for a panel that reconnects to it', async () => {
    const f = fixture()
    const id = crypto.randomUUID()
    await f.native(id, 'one')
    expect((await f.service.getRunSnapshot(id))?.target).toEqual({
      type: 'browseros',
      providerId: 'p1',
    })
    await (await f.acp(id, 'two')).text()
    expect((await f.service.getRunSnapshot(id))?.target).toEqual({
      type: 'claude',
      agentId: AGENT_ID,
    })
  })
})

describe('Try again after a turn that failed before any reply', () => {
  const failing: Script = () => {
    throw new Error('invalid api key')
  }

  it('saves the message once for a model provider', async () => {
    const f = fixture()
    const id = crypto.randomUUID()
    script = failing
    await f.native(id, 'book a table')
    script = () => reply('booked')
    await f.native(id, 'book a table', { retry: true })

    expect(transcript(f.rows.get(id))).toEqual([
      'user: book a table',
      'assistant: booked',
    ])
  })

  it('saves the message once for a CLI agent', async () => {
    const f = fixture()
    const id = crypto.randomUUID()
    acpOutcome = { error: 'boom' }
    await (await f.acp(id, 'book a table')).text()
    acpOutcome = { text: 'booked' }
    await (await f.acp(id, 'book a table', { retry: true })).text()

    expect(transcript(f.rows.get(id))).toEqual([
      'user: book a table',
      'assistant: booked',
    ])
  })

  it('keeps the message when the CLI agent refuses the retry', async () => {
    const f = fixture()
    const id = crypto.randomUUID()
    acpOutcome = { error: 'boom' }
    await (await f.acp(id, 'my long typed text')).text()
    acpOutcome = { busy: true }
    const refused = await f.acp(id, 'my long typed text', { retry: true })
    expect(refused.status).toBe(409)
    expect(transcript(await f.service.getRunSnapshot(id))).toEqual([
      'user: my long typed text',
    ])
    acpOutcome = { text: 'hi' }
    await (await f.acp(id, 'hello?')).text()

    expect(transcript(f.rows.get(id))).toEqual([
      'user: my long typed text',
      'user: hello?',
      'assistant: hi',
    ])
  })

  it('keeps the message when a model provider cannot start the retry', async () => {
    const f = fixture()
    const id = crypto.randomUUID()
    script = failing
    await f.native(id, 'my long typed text')
    cannotStart = true
    await f
      .native(id, 'my long typed text', { retry: true })
      .catch(() => undefined)
    cannotStart = false
    expect(transcript(await f.service.getRunSnapshot(id))).toEqual([
      'user: my long typed text',
    ])
    script = () => reply('hi')
    await f.native(id, 'hello?')

    expect(transcript(f.rows.get(id))).toEqual([
      'user: my long typed text',
      'user: hello?',
      'assistant: hi',
    ])
  })

  it('saves the message once when the server restarted in between', async () => {
    const before = fixture()
    const id = crypto.randomUUID()
    acpOutcome = { error: 'boom' }
    await (await before.acp(id, 'book a table')).text()

    const after = fixture(before.rows)
    acpOutcome = { text: 'booked' }
    await (await after.acp(id, 'book a table', { retry: true })).text()

    const saved = ['user: book a table', 'assistant: booked']
    expect(transcript(after.rows.get(id))).toEqual(saved)
    expect(transcript(await after.service.getRunSnapshot(id))).toEqual(saved)
  })

  it('saves it once in a chat that another agent worked in before', async () => {
    const before = fixture()
    const id = crypto.randomUUID()
    await before.native(id, 'hello')
    acpOutcome = { error: 'boom' }
    await (await before.acp(id, 'book a table')).text()

    const after = fixture(before.rows)
    acpOutcome = { busy: true }
    await after.acp(id, 'book a table', { retry: true })
    const failed = ['user: hello', 'assistant: ok', 'user: book a table']
    expect(transcript(await after.service.getRunSnapshot(id))).toEqual(failed)

    acpOutcome = { text: 'booked' }
    await (await after.acp(id, 'book a table', { retry: true })).text()
    const saved = [...failed, 'assistant: booked']
    expect(transcript(after.rows.get(id))).toEqual(saved)
    expect(transcript(await after.service.getRunSnapshot(id))).toEqual(saved)
  })

  it('keeps a note about a message that was still waiting', async () => {
    const f = fixture()
    const id = crypto.randomUUID()
    acpOutcome = { hold: true }
    const response = await f.acp(id, 'book a table')
    await Bun.sleep(20)
    expect(await f.service.steer(id, 'for two people')).toBe(true)
    await f.service.stop(id)
    await response.text().catch(() => '')
    await Bun.sleep(20)
    acpOutcome = { text: 'booked' }
    await (await f.acp(id, 'book a table', { retry: true })).text()

    expect(transcript(f.rows.get(id))).toEqual([
      'user: for two people',
      'user: book a table',
      'assistant: booked',
    ])
  })

  it('leaves a message alone that was sent twice before it failed', async () => {
    const f = fixture()
    const id = crypto.randomUUID()
    acpOutcome = { error: 'boom' }
    await (await f.acp(id, 'hello')).text()
    await (await f.acp(id, 'hello')).text()
    acpOutcome = { text: 'hi' }
    await (await f.acp(id, 'hello', { retry: true })).text()

    expect(transcript(f.rows.get(id))).toEqual([
      'user: hello',
      'user: hello',
      'assistant: hi',
    ])
  })

  it('keeps both messages when the user really sent the text twice', async () => {
    const f = fixture()
    const id = crypto.randomUUID()
    script = failing
    await f.native(id, 'hello')
    script = () => reply('hi')
    await f.native(id, 'hello')

    expect(transcript(f.rows.get(id))).toEqual([
      'user: hello',
      'user: hello',
      'assistant: hi',
    ])
  })
})

describe('a CLI agent turn cut short by "steer now"', () => {
  it('is saved while the next turn is still going', async () => {
    const f = fixture()
    const id = crypto.randomUUID()
    acpOutcome = { text: 'Here is half', hold: true }
    const response = await f.acp(id, 'write an essay')
    await Bun.sleep(20)
    f.runs.enqueueSteer(id, 'make it short')
    acpOutcome = { hold: true }
    expect(f.runs.interruptTurn(id)).toBe('interrupted')
    await Bun.sleep(20)

    expect((await f.service.getRunSnapshot(id))?.status).toBe('running')
    expect(transcript(f.rows.get(id))).toEqual([
      'user: write an essay',
      'assistant: Here is half',
    ])
    await f.service.stop(id)
    await response.text().catch(() => '')
  })
})
