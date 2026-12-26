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

  const create = spyOn(aiSdkAgentModule.AiSdkAgent, 'create')
  cleanups.push(() => create.mockRestore())
  create.mockImplementation(async ({ resolvedConfig }) => {
    const config = resolvedConfig as ResolvedAgentConfig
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
})
