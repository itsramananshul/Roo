/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Changing the access mode while Roo's own agent works: a real ChatService,
 * SessionStore and AI SDK agent with a scripted model. Only the MCP-backed
 * agent construction is replaced, because it needs a live browser. It lives in
 * the agent group for the reason given in chat-model-steer.test.ts.
 */

import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LanguageModelV3StreamPart } from '@ai-sdk/provider'
import type { ChatAccessMode } from '@roo/shared/schemas/agent'
import * as aiModule from 'ai'
import { ToolLoopAgent, tool, type UIMessage } from 'ai'
import { MockLanguageModelV3 } from 'ai/test'
import { z } from 'zod'
import { accessModeRules } from '../../src/agent/access-mode-rules'
import * as aiSdkAgentModule from '../../src/agent/ai-sdk-agent'
import { SessionStore } from '../../src/agent/session-store'
import { ChatService } from '../../src/api/services/chat-service'
import { ConversationRuns } from '../../src/api/services/conversation-runs'
import { askUserBroker } from '../../src/lib/ask-user/ask-user-broker'
import { DbConversationStore } from '../../src/lib/conversations/conversation-store'
import { closeDb, initializeDb } from '../../src/lib/db'

const isolated =
  typeof aiSdkAgentModule.createAgentPrepareStep === 'function' &&
  !('mock' in aiModule.createAgentUIStream)

const usage = {
  inputTokens: {
    total: 1,
    noCache: 1,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
}
const finish = (unified: 'stop' | 'tool-calls'): LanguageModelV3StreamPart => ({
  type: 'finish',
  finishReason: { unified, raw: unified },
  usage,
})
const answer: LanguageModelV3StreamPart[] = [
  { type: 'text-start', id: 't' },
  { type: 'text-delta', id: 't', delta: 'done' },
  { type: 'text-end', id: 't' },
  finish('stop'),
]
const clicks = (count: number): LanguageModelV3StreamPart[] => [
  ...Array.from({ length: count }, (_, index) => ({
    type: 'tool-call' as const,
    toolCallId: `call_${crypto.randomUUID()}`,
    toolName: 'click',
    input: JSON.stringify({ button: index }),
  })),
  finish('tool-calls'),
]

const pause = () => new Promise((resolve) => setTimeout(resolve, 20))

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

/** Every model answer and click, with the mode its agent was built for. */
function openChat(options: {
  script: (call: number) => LanguageModelV3StreamPart[]
  onClick?: (button: number) => Promise<void> | void
}) {
  const dir = mkdtempSync(join(tmpdir(), 'roo-native-access-mode-'))
  initializeDb({ dbPath: join(dir, 'roo.sqlite') })
  cleanups.push(() => {
    closeDb()
    rmSync(dir, { recursive: true, force: true })
  })
  const modelCalls: { mode?: ChatAccessMode; prompt: string }[] = []
  const clicked: { mode?: ChatAccessMode; button: number }[] = []
  const create = spyOn(aiSdkAgentModule.AiSdkAgent, 'create')
  cleanups.push(() => create.mockRestore())
  /** What the tools are told the user asked for, at each model call. */
  const asked: (string | undefined)[] = []
  create.mockImplementation(async ({ resolvedConfig, userRequest }) => {
    const mode = resolvedConfig.accessMode
    return {
      messages: [] as UIMessage[],
      toolNames: new Set(['click']),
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
        model: new MockLanguageModelV3({
          doStream: async ({ prompt, abortSignal }) => {
            // A model takes a moment to answer, and none once it is cut off.
            await pause()
            abortSignal?.throwIfAborted()
            modelCalls.push({ mode, prompt: JSON.stringify(prompt) })
            asked.push(userRequest?.())
            const parts = options.script(modelCalls.length - 1)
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
        tools: {
          click: tool({
            inputSchema: z.object({ button: z.number() }),
            execute: async ({ button }) => {
              await options.onClick?.(button)
              clicked.push({ mode, button })
              return 'clicked'
            },
          }),
        },
      }),
    } as never
  })

  const conversationId = crypto.randomUUID()
  /** What the tool call under way is told about the mode. */
  const leaseModes: (ChatAccessMode | undefined)[] = []
  const service = new ChatService({
    sessionStore: new SessionStore(),
    browser: {
      resolveTabIds: mock(async () => new Map<number, number>()),
      listPages: mock(async () => []),
    } as never,
    browserMcp: {
      createLease: mock(() => ({
        token: 'lease',
        updateBrowserContext: () => {},
        updateTurn: ({ accessMode }: { accessMode?: ChatAccessMode }) => {
          if (accessMode !== undefined) leaseModes.push(accessMode)
        },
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
    conversationId,
    asked,
    leaseModes,
    modelCalls,
    clicked,
    pick: (mode: ChatAccessMode) => service.setAccessMode(conversationId, mode),
    saved: () => new DbConversationStore().get(conversationId),
    send: async (message: string, accessMode: ChatAccessMode) => {
      const response = await service.processMessage(
        {
          target: { type: 'browseros', providerId: 'p' },
          conversationId,
          message,
          provider: 'openai',
          model: 'gpt-5',
          apiKey: 'fake-key',
          persist: true,
          memoryEnabled: false,
          mode: 'agent',
          isScheduledTask: false,
          accessMode,
        } as never,
        new AbortController().signal,
      )
      return response.text()
    },
  }
}

describe.skipIf(!isolated)('changing the access mode while Roo works', () => {
  it('takes the next step in the new mode, after the click under way', async () => {
    const chat = openChat({
      // The agent wants two more clicks; only the first runs in the old mode.
      script: (call) => (call < 2 ? clicks(1) : answer),
      onClick: async () => {
        if (chat.modelCalls.length > 1) return
        await pause()
        await chat.pick('manual')
        await pause()
      },
    })
    await chat.send('send the form', 'full')

    expect(chat.clicked.map((click) => click.mode)).toEqual(['full', 'manual'])
    expect(chat.modelCalls.map((call) => call.mode)).toEqual([
      'full',
      'manual',
      'manual',
    ])
    // The agent knows about the change and what it already did.
    const prompt = chat.modelCalls[1]?.prompt ?? ''
    expect(prompt).toContain(
      JSON.stringify(accessModeRules('manual')).slice(1, -1),
    )
    expect(prompt).toContain('clicked')

    const saved = await chat.saved()
    expect(saved?.accessMode).toBe('manual')
    expect(saved?.lastUserMessage).toBe('send the form')
  })

  it("keeps the user's own request for the tools in the new mode", async () => {
    const chat = openChat({
      script: (call) => (call === 0 ? clicks(1) : answer),
      onClick: () => chat.pick('auto').then(() => undefined),
    })
    await chat.send('delete the old drafts', 'full')
    await chat.send('now sort the rest', 'full')
    expect(chat.modelCalls.map((call) => call.mode)).toContain('auto')
    expect(chat.asked).toEqual([
      'delete the old drafts',
      'delete the old drafts',
      'now sort the rest',
    ])
  })

  it('tells the click under way about every pick', async () => {
    const chat = openChat({
      script: (call) => (call === 0 ? clicks(1) : answer),
      onClick: async () => {
        await chat.pick('manual')
        expect(chat.leaseModes).toEqual(['manual'])
        await chat.pick('full')
        expect(chat.leaseModes).toEqual(['manual', 'full'])
        await chat.pick('auto')
      },
    })
    await chat.send('send the form', 'full')
    expect(chat.leaseModes).toEqual(['manual', 'full', 'auto'])
    expect(chat.clicked.map((click) => click.mode)).toEqual(['full'])
    expect(chat.modelCalls.map((call) => call.mode)).toEqual(['full', 'auto'])
  })

  it('waits for every click the agent made in one step', async () => {
    const chat = openChat({
      script: (call) => (call === 0 ? clicks(2) : answer),
      onClick: async (button) => {
        await pause()
        if (button === 0) await chat.pick('auto')
        else for (let i = 0; i < 3; i++) await pause()
      },
    })
    await chat.send('press both', 'full')
    expect(chat.clicked).toHaveLength(2)
    expect(chat.modelCalls.map((call) => call.mode)).toEqual(['full', 'auto'])
  })

  it('answers an open question when the user switches to Full access', async () => {
    let response: unknown
    const chat = openChat({
      script: (call) => (call === 0 ? clicks(1) : answer),
      onClick: async () => {
        const asked = askUserBroker.ask({
          conversationId: chat.conversationId,
          kind: 'approval',
          question: 'Send the form?',
        })
        await pause()
        await chat.pick('full')
        response = await asked.answer
      },
    })
    await chat.send('send the form', 'manual')
    expect(response).toMatchObject({ kind: 'approval', approved: true })
    expect(chat.modelCalls.map((call) => call.mode)).toEqual(['manual', 'full'])
    expect((await chat.saved())?.accessMode).toBe('full')
  })

  it('goes back to the picked mode for the next message of the chat', async () => {
    const chat = openChat({ script: () => answer })
    await chat.send('hello', 'full')
    await chat.pick('manual')
    await chat.send('again', 'manual')
    expect(chat.modelCalls.map((call) => call.mode)).toEqual(['full', 'manual'])
    expect((await chat.saved())?.accessMode).toBe('manual')
  })
})
