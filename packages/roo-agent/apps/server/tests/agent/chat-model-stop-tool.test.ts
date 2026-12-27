/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Stop during a tool call, on the model path end to end: a real ChatService,
 * ConversationRuns and AI SDK ToolLoopAgent driven by a scripted mock model.
 *
 * A Stop that lands while a tool is still running used to leave the assistant's
 * tool call in history with no result. The next turn's prompt then failed in
 * the AI SDK with MissingToolResultsError, and the conversation was unusable.
 *
 * It lives in the agent group on purpose: api tests mock `ai` and the agent
 * module process wide, which would bypass the scripted model.
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
import type {
  LanguageModelV3CallOptions,
  LanguageModelV3StreamPart,
} from '@ai-sdk/provider'
import * as aiModule from 'ai'
import { isLoopFinished, ToolLoopAgent, tool, type UIMessage } from 'ai'
import { MockLanguageModelV3 } from 'ai/test'
import { z } from 'zod'
import * as aiSdkAgentModule from '../../src/agent/ai-sdk-agent'
import { STOPPED_TOOL_ERROR_TEXT } from '../../src/agent/message-validation'
import {
  sessionModelConfig,
  sessionPromptConfig,
} from '../../src/agent/session-store'
import { ChatService } from '../../src/api/services/chat-service'
import { ConversationRuns } from '../../src/api/services/conversation-runs'
import { askUserBroker } from '../../src/lib/ask-user/ask-user-broker'

type Prompt = LanguageModelV3CallOptions['prompt']

/** See chat-model-steer.test.ts: a process that mocked `ai` cannot run this. */
const isolated =
  typeof aiSdkAgentModule.createAgentPrepareStep === 'function' &&
  !('mock' in aiModule.createAgentUIStream)

const RUN_GUARD_MS = 4_000
const liveRuns = new Set<() => Promise<void>>()

const usage = {
  inputTokens: {
    total: 10,
    noCache: 10,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 5, reasoning: undefined },
}

function textParts(text: string): LanguageModelV3StreamPart[] {
  return [
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta: text },
    { type: 'text-end', id: 't' },
    { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage },
  ]
}

function toolCallParts(toolCallId: string): LanguageModelV3StreamPart[] {
  return [
    {
      type: 'tool-call',
      toolCallId,
      toolName: 'wait_for_page',
      input: '{}',
    },
    {
      type: 'finish',
      finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
      usage,
    },
  ]
}

function fixture(options: {
  script: (call: number) => LanguageModelV3StreamPart[]
  history?: UIMessage[]
}) {
  const conversationId = crypto.randomUUID()
  const runs = new ConversationRuns()
  const prompts: Prompt[] = []
  let toolStarted!: () => void
  const toolRunning = new Promise<void>((resolve) => {
    toolStarted = resolve
  })
  const model = new MockLanguageModelV3({
    doStream: async (callOptions: LanguageModelV3CallOptions) => {
      prompts.push(callOptions.prompt)
      const parts = options.script(prompts.length - 1)
      return {
        stream: new ReadableStream<LanguageModelV3StreamPart>({
          start(controller) {
            for (const part of parts) controller.enqueue(part)
            controller.close()
          },
        }),
      }
    },
  })
  const session: Record<string, unknown> = {}
  const closePage = mock(async () => {})
  const agent = {
    messages: [...(options.history ?? [])] as UIMessage[],
    toolNames: new Set(['wait_for_page']),
    appendUserMessage(text: string, files: UIMessage['parts'] = []) {
      this.messages.push({
        id: crypto.randomUUID(),
        role: 'user',
        parts: [{ type: 'text', text }, ...files],
      })
    },
    customMcpToolsChanged: async () => false,
    dispose: async () => {},
    toolLoopAgent: new ToolLoopAgent({
      model,
      instructions: 'BASE PROMPT',
      tools: {
        // A slow tool that only ends when the run is stopped.
        wait_for_page: tool({
          description: 'Waits for the page.',
          inputSchema: z.object({}),
          execute: async (_input, { abortSignal }) => {
            toolStarted()
            await new Promise<void>((_resolve, reject) => {
              if (abortSignal?.aborted) reject(abortSignal.reason)
              abortSignal?.addEventListener('abort', () =>
                reject(abortSignal.reason),
              )
            })
            return 'loaded'
          },
        }),
      },
      stopWhen: [isLoopFinished()],
      prepareStep: aiSdkAgentModule.createAgentPrepareStep({
        conversationId,
        instructions: 'BASE PROMPT',
        instructionsForGoal: (goal) => `BASE PROMPT\n<goal>${goal}</goal>`,
        prepareMessages: (messages) => messages,
        drainSteers: () => runs.takeSteers(conversationId),
        compact: (stepOptions) => ({ messages: stepOptions.messages }),
      }),
    }),
  }
  Object.assign(session, {
    agent,
    browserToolLease: { updateBrowserContext: () => {}, revoke: () => {} },
    mcpServerKey: '',
    workingDir: undefined,
    accessMode: 'full',
    modelConfig: sessionModelConfig({
      conversationId,
      provider: 'openai',
      model: 'gpt-5',
      apiKey: 'test-key',
    }),
    promptConfig: sessionPromptConfig({}),
  })
  const service = new ChatService({
    conversationStore: {
      get: async () => null,
      getAccessMode: async () => undefined,
      setAccessMode: async () => false,
      save: async () => {},
    } as never,
    runStates: {
      get: async () => undefined,
      begin: async () => {},
      updateProgress: async () => {},
      finish: async () => {},
      delete: async () => {},
    } as never,
    sessionStore: {
      get: () => session,
      set: () => {},
      remove: () => true,
      delete: async () => true,
      count: () => 1,
    } as never,
    browser: {
      resolveTabIds: mock(async () => new Map<number, number>()),
      listPages: mock(async () => []),
      closePage,
    } as never,
    browserMcp: { createLease: mock(() => ({})) } as never,
    serverPort: 9100,
    conversationRuns: runs,
    memory: {
      retrieve: mock(async () => undefined),
      learn: mock(async () => {}),
    } as never,
  })
  const stopRun = async () => {
    await service.stop(conversationId)
  }
  liveRuns.add(stopRun)
  const send = async (message: string) => {
    const guard = setTimeout(() => void stopRun(), RUN_GUARD_MS)
    try {
      const response = await service.processMessage(
        {
          target: { type: 'browseros' },
          conversationId,
          message,
          provider: 'openai',
          model: 'gpt-5',
          apiKey: 'test-key',
          persist: false,
          memoryEnabled: false,
          mode: 'agent',
          isScheduledTask: false,
        } as never,
        new AbortController().signal,
      )
      return await response.text()
    } finally {
      clearTimeout(guard)
    }
  }
  return {
    service,
    runs,
    agent,
    prompts,
    conversationId,
    send,
    toolRunning,
    session,
    closePage,
  }
}

type ToolLikePart = {
  type: string
  toolCallId?: string
  state?: string
  errorText?: string
}

function toolPartsOf(messages: UIMessage[]): ToolLikePart[] {
  return messages
    .flatMap((message) => message.parts as ToolLikePart[])
    .filter(
      (part) => part.type === 'dynamic-tool' || part.type.startsWith('tool-'),
    )
}

afterEach(async () => {
  for (const stop of [...liveRuns]) await stop()
  liveRuns.clear()
})

describe.skipIf(!isolated)('model-path Stop during a tool call', () => {
  it('records a stopped result for the running tool and lets the next turn run', async () => {
    const toolCallId = `call_${crypto.randomUUID()}`
    const f = fixture({
      script: (call) =>
        call === 0 ? toolCallParts(toolCallId) : textParts('fresh answer'),
    })

    const first = f.send('open the dashboard')
    await f.toolRunning
    await f.service.stop(f.conversationId)
    await first
    // The stopped turn's onFinish may land just after the run settles.
    await new Promise((resolve) => setTimeout(resolve, 10))

    const stopped = toolPartsOf(f.agent.messages).find(
      (part) => part.toolCallId === toolCallId,
    )
    expect(stopped?.state).toBe('output-error')
    expect(stopped?.errorText).toBe(STOPPED_TOOL_ERROR_TEXT)
    // The panel's published copy shows it stopped too, not running.
    const published = toolPartsOf(
      f.runs.getSnapshot(f.conversationId)?.messages ?? [],
    ).find((part) => part.toolCallId === toolCallId)
    expect(published?.state).toBe('output-error')

    const body = await f.send('try something else')

    expect(body).not.toContain('MissingToolResults')
    expect(body).not.toContain('"type":"error"')
    expect(body).toContain('fresh answer')
    expect(f.prompts).toHaveLength(2)
    // The provider saw the call answered by the stopped result.
    const toolMessage = (f.prompts[1] ?? []).find(
      (message) => message.role === 'tool',
    )
    const result = Array.isArray(toolMessage?.content)
      ? toolMessage.content.find(
          (part) =>
            part.type === 'tool-result' && part.toolCallId === toolCallId,
        )
      : undefined
    expect(result).toBeDefined()
    expect(JSON.stringify(result)).toContain(STOPPED_TOOL_ERROR_TEXT)
  })

  it('ends a scheduled run with its open question and its hidden page', async () => {
    const f = fixture({ script: () => toolCallParts('call_1') })
    f.session.scheduledPageId = 7
    const run = f.send('check the prices')
    await f.toolRunning
    askUserBroker.register({
      conversationId: f.conversationId,
      kind: 'question',
      question: 'Which shop?',
    })

    expect(await f.service.endRun(f.conversationId)).toBe(true)
    await run
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(toolPartsOf(f.agent.messages)[0]?.state).toBe('output-error')
    expect(f.prompts).toHaveLength(1)
    expect(askUserBroker.list(f.conversationId)).toEqual([])
    expect(f.closePage.mock.calls).toEqual([[7]] as never)
    expect(await f.service.endRun(f.conversationId)).toBe(false)
  })

  it('does not replay a saved reply that is only line breaks', async () => {
    const f = fixture({
      script: () => textParts('answered'),
      history: [
        {
          id: 'u1',
          role: 'user',
          parts: [{ type: 'text', text: 'hello' }],
        },
        {
          id: 'a1',
          role: 'assistant',
          parts: [
            { type: 'step-start' },
            { type: 'text', text: '\n\n', state: 'streaming' },
          ],
        },
      ],
    })

    const body = await f.send('again')

    expect(body).not.toContain('"type":"error"')
    expect(body).toContain('answered')
    expect(f.prompts).toHaveLength(1)
    const assistantMessages = (f.prompts[0] ?? []).filter(
      (message) => message.role === 'assistant',
    )
    expect(assistantMessages).toEqual([])
  })

  it('repairs a history already broken by an unanswered tool call', async () => {
    const brokenCallId = `call_${crypto.randomUUID()}`
    const f = fixture({
      script: () => textParts('recovered'),
      history: [
        {
          id: 'u1',
          role: 'user',
          parts: [{ type: 'text', text: 'open the dashboard' }],
        },
        {
          id: 'a1',
          role: 'assistant',
          parts: [
            { type: 'step-start' },
            {
              type: 'tool-wait_for_page',
              toolCallId: brokenCallId,
              state: 'input-available',
              input: {},
            },
          ],
        },
      ],
    })

    const body = await f.send('are you there?')

    expect(body).not.toContain('"type":"error"')
    expect(body).toContain('recovered')
    expect(f.prompts).toHaveLength(1)
    const repaired = toolPartsOf(f.agent.messages).find(
      (part) => part.toolCallId === brokenCallId,
    )
    expect(repaired?.state).toBe('output-error')
  })
})
