/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * An open chat whose model, key or context window changes: a real ChatService,
 * SessionStore and AI SDK agent, with the real OpenAI client talking to a
 * scripted local server. Only the MCP-backed agent construction is replaced,
 * because it needs a live browser. It lives in the agent group for the reason
 * given in chat-model-steer.test.ts.
 */

import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { createOpenAI, openai } from '@ai-sdk/openai'
import * as aiModule from 'ai'
import {
  dynamicTool,
  jsonSchema,
  ToolLoopAgent,
  type ToolSet,
  tool,
  type UIMessage,
} from 'ai'
import { z } from 'zod'
import * as aiSdkAgentModule from '../../src/agent/ai-sdk-agent'
import { type AgentSession, SessionStore } from '../../src/agent/session-store'
import type { ResolvedAgentConfig } from '../../src/agent/types'
import { ChatService } from '../../src/api/services/chat-service'
import { ConversationRuns } from '../../src/api/services/conversation-runs'

const isolated =
  typeof aiSdkAgentModule.createAgentPrepareStep === 'function' &&
  !('mock' in aiModule.createAgentUIStream)

const SCREENSHOT = `iVBOR${'A'.repeat(50_000)}`
const NATIVE_MODEL = 'gpt-5.6'
const GENERIC_MODEL = 'gpt-5'

interface InputItem {
  type?: string
  id?: string
  name?: string
  output?: unknown
}

function sse(items: Record<string, unknown>[], id: string): Response {
  const events: Record<string, unknown>[] = [
    { type: 'response.created', response: { id, created_at: 1, model: 'm' } },
  ]
  for (const [index, item] of items.entries()) {
    const at = { output_index: index }
    events.push({
      type: 'response.output_item.added',
      ...at,
      item: {
        ...item,
        ...(item.type === 'reasoning' && { summary: [] }),
        ...(item.type === 'message' && { content: [] }),
      },
    })
    if (item.type === 'reasoning') {
      events.push(
        {
          type: 'response.reasoning_summary_part.added',
          item_id: item.id,
          summary_index: 0,
        },
        {
          type: 'response.reasoning_summary_text.delta',
          item_id: item.id,
          summary_index: 0,
          delta: 'thinking it over',
        },
      )
    }
    if (item.type === 'message') {
      events.push({
        type: 'response.output_text.delta',
        item_id: item.id,
        ...at,
        content_index: 0,
        delta: 'an answer',
      })
    }
    events.push({ type: 'response.output_item.done', ...at, item })
  }
  events.push({
    type: 'response.completed',
    response: { id, usage: { input_tokens: 1, output_tokens: 1 } },
  })
  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

/** One chat against a model server that knows only the ids it gave each key. */
function openChat(history: UIMessage[] = []) {
  const bodies: { input: InputItem[] }[] = []
  let count = 0
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const account = request.headers.get('authorization')?.slice(-1)
      const body = (await request.json()) as { input: InputItem[] }
      bodies.push(body)
      const unknown = body.input.find(
        (item) =>
          item.type === 'item_reference' && !item.id?.includes(`_${account}_`),
      )
      if (unknown) {
        return Response.json(
          { error: { message: `Item with id '${unknown.id}' not found.` } },
          { status: 400 },
        )
      }
      const id = `${account}_${++count}`
      const wantsNote = JSON.stringify(body.input.at(-1)).includes('WRITE')
      return sse(
        wantsNote
          ? [
              { type: 'reasoning', id: `rs_${id}`, summary: [] },
              {
                type: 'function_call',
                id: `fc_${id}`,
                call_id: `call_${id}`,
                name: 'write_note',
                arguments: '{}',
                status: 'completed',
              },
            ]
          : [
              {
                type: 'message',
                id: `msg_${id}`,
                role: 'assistant',
                content: [
                  { type: 'output_text', text: 'an answer', annotations: [] },
                ],
              },
            ],
        `resp_${id}`,
      )
    },
  })
  cleanups.push(() => server.stop(true))

  const configs: ResolvedAgentConfig[] = []
  const create = spyOn(aiSdkAgentModule.AiSdkAgent, 'create')
  cleanups.push(() => create.mockRestore())
  create.mockImplementation(async ({ resolvedConfig }) => {
    const config = resolvedConfig as ResolvedAgentConfig
    configs.push(config)
    const generic = dynamicTool({
      inputSchema: jsonSchema({ type: 'object' }),
      execute: async () => ({ content: [] }),
      // What the MCP client does with a tool result.
      toModelOutput: ({ output }) =>
        'content' in (output as object)
          ? { type: 'content', value: [{ type: 'text', text: 'seen' }] }
          : { type: 'json', value: output as never },
    })
    const tools: ToolSet = {
      computer:
        config.model === NATIVE_MODEL
          ? openai.tools.computer({
              execute: async () => {
                throw new Error('not used')
              },
            })
          : generic,
      ...((config.contextWindowSize ?? 0) >= 32_000 && {
        write_note: tool({
          inputSchema: z.object({}),
          execute: async () => 'noted',
        }),
      }),
    }
    return {
      messages: [] as UIMessage[],
      toolNames: new Set(Object.keys(tools)),
      missingMcpServers: [],
      appendUserMessage(text: string) {
        this.messages.push({
          id: crypto.randomUUID(),
          role: 'user',
          parts: [{ type: 'text', text }],
        })
      },
      customMcpToolsChanged: async () => false,
      dispose: async () => {},
      toolLoopAgent: new ToolLoopAgent({
        model: createOpenAI({
          apiKey: config.apiKey,
          baseURL: config.baseUrl,
        })(config.model),
        tools,
      }),
    } as never
  })

  const conversationId = crypto.randomUUID()
  const sessions = new SessionStore()
  let saved = history
  const service = new ChatService({
    sessionStore: sessions,
    conversationStore: {
      get: async () =>
        saved.length > 0
          ? { messages: structuredClone(saved), targetType: 'browseros' }
          : null,
      save: async (input: { messages: UIMessage[] }) => {
        saved = structuredClone(input.messages)
      },
    } as never,
    browser: {
      resolveTabIds: mock(async () => new Map<number, number>()),
      listPages: mock(async () => []),
    } as never,
    browserMcp: {
      createLease: mock(() => ({
        token: 'lease',
        updateBrowserContext: () => {},
        revoke: () => {},
      })),
    } as never,
    serverPort: 9100,
    conversationRuns: new ConversationRuns(),
    memory: {
      retrieve: mock(async () => undefined),
      learn: mock(async () => {}),
    } as never,
  })
  return {
    bodies,
    configs,
    saved: () => saved,
    session: () => sessions.get(conversationId) as AgentSession,
    send: async (message: string, change: Record<string, unknown> = {}) => {
      const response = await service.processMessage(
        {
          target: { type: 'browseros', providerId: 'p' },
          conversationId,
          message,
          provider: 'openai',
          model: GENERIC_MODEL,
          apiKey: 'fake-A',
          baseUrl: `http://127.0.0.1:${server.port}`,
          contextWindowSize: 200_000,
          persist: true,
          memoryEnabled: false,
          mode: 'agent',
          isScheduledTask: false,
          ...change,
        } as never,
        new AbortController().signal,
      )
      return response.text()
    },
  }
}

const partTypes = (messages: UIMessage[]) =>
  messages.flatMap((message) => message.parts.map((part) => part.type))

function historyWith(part: Record<string, unknown>): UIMessage[] {
  return [
    { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'look' }] },
    {
      id: 'a1',
      role: 'assistant',
      parts: [
        { type: 'step-start' },
        {
          toolCallId: 'call_old',
          state: 'output-available',
          ...part,
        } as never,
        { type: 'step-start' },
        { type: 'text', text: 'I looked.' },
      ],
    },
  ]
}

const OPENAI_STEP = {
  type: 'tool-computer',
  input: {
    status: 'completed',
    actions: [{ type: 'screenshot' }],
    pendingSafetyChecks: [],
  },
  output: {
    output: {
      type: 'computer_screenshot',
      imageUrl: `data:image/png;base64,${SCREENSHOT}`,
    },
  },
  callProviderMetadata: { openai: { itemId: 'cu_A_1' } },
}
const ANTHROPIC_STEP = {
  type: 'tool-computer',
  input: { action: 'left_click', coordinate: [1, 2] },
  output: {
    text: 'Clicked the button',
    image: { type: 'image', data: SCREENSHOT, mimeType: 'image/png' },
    isError: false,
  },
}
const GENERIC_STEP = {
  type: 'dynamic-tool',
  toolName: 'computer',
  input: { page: 1, action: 'screenshot' },
  output: {
    content: [
      { type: 'text', text: 'Took a screenshot' },
      { type: 'image', data: SCREENSHOT, mimeType: 'image/png' },
    ],
  },
}

describe.skipIf(!isolated)('changing the model of an open chat', () => {
  it('keeps every saved step when a smaller window drops its tool', async () => {
    const chat = openChat()
    await chat.send('please WRITE a note')
    const before = structuredClone(chat.saved())
    expect(partTypes(before)).toContain('tool-write_note')
    expect(partTypes(before)).toContain('reasoning')

    const reply = await chat.send('thanks', { contextWindowSize: 16_000 })

    expect(reply).not.toContain('errorText')
    // The smaller agent has no such tool, so it is not told about the step.
    expect(JSON.stringify(chat.bodies.at(-1))).not.toContain('write_note')
    expect(chat.saved().slice(0, before.length)).toEqual(before)
    expect(chat.saved()).toHaveLength(before.length + 2)

    await chat.send('and now', { contextWindowSize: 200_000 })
    expect(JSON.stringify(chat.bodies.at(-1)?.input)).toContain('write_note')
  })

  for (const [name, step, model] of [
    ['OpenAI screenshots to the generic tool', OPENAI_STEP, GENERIC_MODEL],
    ['Claude screenshots to the generic tool', ANTHROPIC_STEP, GENERIC_MODEL],
    ['Claude screenshots to the OpenAI tool', ANTHROPIC_STEP, NATIVE_MODEL],
    ['generic screenshots to the OpenAI tool', GENERIC_STEP, NATIVE_MODEL],
  ] as const) {
    it(`never sends ${name} as text`, async () => {
      const history = historyWith(step)
      const chat = openChat(history)

      const reply = await chat.send('go on', { model })

      expect(reply).not.toContain('errorText')
      expect(chat.bodies).toHaveLength(1)
      expect(JSON.stringify(chat.bodies[0])).not.toContain(SCREENSHOT)
      const { text, content } = step.output as {
        text?: string
        content?: { text?: string }[]
      }
      const note = text ?? content?.[0]?.text
      if (note) expect(JSON.stringify(chat.bodies[0])).toContain(note)
      expect(chat.saved().slice(0, 2)).toEqual(history)
    })
  }

  it('gives Claude tool call ids it accepts, each of them unique', async () => {
    const history = historyWith({
      ...GENERIC_STEP,
      toolCallId: 'functions.computer:0',
    })
    // Some services count from 0 again in every reply.
    const again = structuredClone(history).map((message) => ({
      ...message,
      id: `${message.id}-again`,
    }))
    const chat = openChat([...history, ...again])
    const callIds = () => {
      const input = chat.bodies.at(-1)?.input as { call_id?: string }[]
      return input.flatMap((item) => item.call_id ?? [])
    }

    await chat.send('go on', { model: 'claude-opus-4-1' })

    expect(callIds()).toEqual([
      // The call and its result, for each of the two steps.
      'functions_computer_0',
      'functions_computer_0',
      'functions_computer_0_2',
      'functions_computer_0_2',
    ])
    expect(chat.saved().slice(0, 4)).toEqual([...history, ...again])

    // The service that made the ids may rely on their format.
    await chat.send('and now', { model: 'kimi-k2' })
    expect(callIds()[0]).toBe('functions.computer:0')
  })

  it('leaves out the old account ids once the key changes', async () => {
    const chat = openChat()
    await chat.send('hello')
    await chat.send('still here')
    expect(chat.bodies[1]?.input.some((i) => i.type === 'item_reference')).toBe(
      true,
    )

    const reply = await chat.send('and now', { apiKey: 'fake-B' })

    expect(reply).not.toContain('errorText')
    expect(
      chat.bodies[2]?.input.filter((i) => i.type === 'item_reference'),
    ).toEqual([])
    expect(JSON.stringify(chat.bodies[2])).toContain('an answer')

    // The new account's own replies can be referenced again.
    expect(await chat.send('more', { apiKey: 'fake-B' })).not.toContain(
      'errorText',
    )
    expect(
      chat.bodies[3]?.input.filter((i) => i.type === 'item_reference'),
    ).toHaveLength(1)
  })

  it('leaves out ids of a chat reopened with another key', async () => {
    const first = openChat()
    await first.send('hello')
    const reopened = openChat(first.saved())

    const reply = await reopened.send('and now', { apiKey: 'fake-B' })

    expect(reply).not.toContain('errorText')
    expect(JSON.stringify(reopened.bodies[0])).toContain('an answer')
  })

  it('uses a changed temperature in an open chat', async () => {
    const chat = openChat()
    await chat.send('hello', { temperature: 0.7 })
    await chat.send('again', { temperature: 0.7 })
    expect(chat.configs.map((config) => config.temperature)).toEqual([0.7])

    await chat.send('next', { temperature: 1.2 })
    expect(chat.configs.map((config) => config.temperature)).toEqual([0.7, 1.2])
  })

  it('refreshes origin, personal instructions and declined apps on an open chat', async () => {
    const chat = openChat()
    await chat.send('hello', {
      origin: 'sidepanel',
      userSystemPrompt: 'Always answer in French.',
      declinedApps: [],
    })
    expect(chat.configs).toHaveLength(1)
    expect(chat.configs[0]).toMatchObject({
      origin: 'sidepanel',
      userSystemPrompt: 'Always answer in French.',
      declinedApps: [],
    })

    await chat.send('next', {
      origin: 'newtab',
      userSystemPrompt: 'Always answer in German.',
      declinedApps: ['Gmail'],
    })
    expect(chat.configs).toHaveLength(2)
    expect(chat.configs[1]).toMatchObject({
      origin: 'newtab',
      userSystemPrompt: 'Always answer in German.',
      declinedApps: ['Gmail'],
    })
    expect(chat.configs[1]?.userSystemPrompt).not.toBe(
      'Always answer in French.',
    )

    await chat.send('back', {
      origin: 'sidepanel',
      userSystemPrompt: 'Always answer in German.',
      declinedApps: ['Gmail'],
    })
    expect(chat.configs).toHaveLength(3)
    expect(chat.configs[2]).toMatchObject({
      origin: 'sidepanel',
      userSystemPrompt: 'Always answer in German.',
      declinedApps: ['Gmail'],
    })
    const saved = chat.saved()
    expect(saved.length).toBeGreaterThan(4)
  })
})
