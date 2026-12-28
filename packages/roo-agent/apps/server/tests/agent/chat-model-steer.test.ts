/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * The model path end to end: a real ChatService, ConversationRuns and AI SDK
 * ToolLoopAgent driven by a scripted mock model. The agent's prepareStep is
 * the production one (createAgentPrepareStep); only the MCP-backed session
 * construction is replaced, because it needs a live browser.
 *
 * It lives in the agent group on purpose: api tests mock `ai` and the agent
 * module process wide, which would bypass the scripted model.
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
import type {
  LanguageModelV3CallOptions,
  LanguageModelV3StreamPart,
} from '@ai-sdk/provider'
import type { BrowserContext } from '@roo/shared/schemas/browser-context'
import * as aiModule from 'ai'
import { isLoopFinished, ToolLoopAgent, tool, type UIMessage } from 'ai'
import { MockLanguageModelV3 } from 'ai/test'
import { z } from 'zod'
import * as aiSdkAgentModule from '../../src/agent/ai-sdk-agent'
import { clearGoal, finishGoal, getGoal, setGoal } from '../../src/agent/goals'
import { STOPPED_TOOL_ERROR_TEXT } from '../../src/agent/message-validation'
import {
  sessionModelConfig,
  sessionPromptConfig,
} from '../../src/agent/session-store'
import { ChatService } from '../../src/api/services/chat-service'
import { ConversationRuns } from '../../src/api/services/conversation-runs'
import {
  actionCacheRecorder,
  scheduleScope,
} from '../../src/lib/action-cache/action-cache-recorder'

type Prompt = LanguageModelV3CallOptions['prompt']

/**
 * Bun's mock.module is process wide. When a file that mocks `ai` or the agent
 * module (chat-service.test.ts does both) ran earlier in this process, the
 * scripted model is never reached, a goal can never finish, and a goal run
 * would loop forever. Such a process cannot run this file; it is skipped.
 */
const isolated =
  typeof aiSdkAgentModule.createAgentPrepareStep === 'function' &&
  !('mock' in aiModule.createAgentUIStream)

/** Hard stop for any run a test leaves going: no test may outlive itself. */
const MAX_MODEL_CALLS = 20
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

function toolParts(): LanguageModelV3StreamPart[] {
  return [
    {
      type: 'tool-call',
      toolCallId: `call_${crypto.randomUUID()}`,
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

function promptTexts(prompt: Prompt): string[] {
  return prompt.map((message) =>
    typeof message.content === 'string'
      ? message.content
      : message.content
          .map((part) => ('text' in part ? part.text : `[${part.type}]`))
          .join(''),
  )
}

/**
 * A conversation whose cached session holds a real ToolLoopAgent. `script`
 * decides each model call's output; `onTool` runs inside the blocking tool.
 */
function fixture(options: {
  script: (call: number, prompt: Prompt) => LanguageModelV3StreamPart[]
  onTool?: (call: number) => Promise<void> | void
  /** Holds a model call open after its first part (for a Stop mid-answer). */
  hold?: (call: number) => Promise<void> | undefined
  /** How many parts a held call sends before it holds; 1 by default. */
  holdAfter?: number
  history?: UIMessage[]
  scheduled?: boolean
}) {
  const conversationId = crypto.randomUUID()
  const runs = new ConversationRuns()
  const prompts: Prompt[] = []
  const systems: string[] = []
  /** The tab the browser tools were told is the active one, each time. */
  const activeTabs: (number | undefined)[] = []
  let toolCalls = 0
  let stopRun: () => Promise<void> = async () => {}
  const model = new MockLanguageModelV3({
    doStream: async (callOptions: LanguageModelV3CallOptions) => {
      prompts.push(callOptions.prompt)
      if (prompts.length > MAX_MODEL_CALLS) void stopRun()
      const system = callOptions.prompt.find((m) => m.role === 'system')
      systems.push(typeof system?.content === 'string' ? system.content : '')
      const call = prompts.length - 1
      const parts = options.script(call, callOptions.prompt)
      const hold = options.hold?.(call)
      return {
        stream: new ReadableStream<LanguageModelV3StreamPart>({
          async start(controller) {
            const split = options.holdAfter ?? 1
            for (const part of parts.slice(0, split)) controller.enqueue(part)
            if (hold) {
              // Like a provider's fetch, a held call ends when the turn's
              // signal aborts (a Stop cancels the stream instead).
              const signal = callOptions.abortSignal
              const aborted = await Promise.race([
                hold.then(() => false),
                new Promise<boolean>((resolve) => {
                  if (signal?.aborted) resolve(true)
                  signal?.addEventListener('abort', () => resolve(true), {
                    once: true,
                  })
                }),
              ])
              if (aborted) {
                try {
                  controller.error(signal?.reason)
                } catch {
                  // Already cancelled by a Stop.
                }
                return
              }
            }
            try {
              for (const part of parts.slice(split)) controller.enqueue(part)
              controller.close()
            } catch {
              // A Stop already cancelled this model stream.
            }
          },
        }),
      }
    },
  })
  const session: Record<string, unknown> & { steered?: string[] } = {}
  const agent = {
    messages: [...(options.history ?? [])] as UIMessage[],
    turnMessages: 0,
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
        wait_for_page: tool({
          description: 'Waits for the page.',
          inputSchema: z.object({}),
          execute: async (_input, { abortSignal }) => {
            toolCalls += 1
            await options.onTool?.(toolCalls)
            abortSignal?.throwIfAborted()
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
        // The service's own, as ChatService.createRooAgent passes it.
        drainSteers: () =>
          drainOf(service).drainSteers({
            conversationId,
            isScheduledTask: options.scheduled,
          }),
        compact: (stepOptions) => ({ messages: stepOptions.messages }),
      }),
    }),
  }
  Object.assign(session, {
    agent,
    browserToolLease: {
      updateBrowserContext: (context?: BrowserContext) =>
        activeTabs.push(context?.activeTab?.id),
      revoke: () => {},
    },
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
    } as never,
    browserMcp: { createLease: mock(() => ({})) } as never,
    serverPort: 9100,
    conversationRuns: runs,
    memory: {
      retrieve: mock(async () => undefined),
      learn: mock(async () => {}),
    } as never,
  })
  stopRun = async () => {
    clearGoal(conversationId)
    await service.stop(conversationId)
  }
  liveRuns.add(stopRun)
  const send = async (message: string, extra: object = {}) => {
    const guard = setTimeout(() => void stopRun(), RUN_GUARD_MS)
    try {
      return await sendOnce(message, extra)
    } finally {
      clearTimeout(guard)
    }
  }
  const sendOnce = async (message: string, extra: object) => {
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
        isScheduledTask: options.scheduled ?? false,
        ...extra,
      } as never,
      new AbortController().signal,
    )
    return response.text()
  }
  return {
    service,
    runs,
    agent,
    prompts,
    systems,
    conversationId,
    send,
    activeTabs,
  }
}

const drainOf = (service: ChatService) =>
  service as unknown as {
    drainSteers(run: {
      conversationId: string
      isScheduledTask?: boolean
    }): string[]
  }

function priorTurns(count: number): UIMessage[] {
  return Array.from({ length: count }, (_, index) => [
    {
      id: `u${index + 1}`,
      role: 'user' as const,
      parts: [{ type: 'text' as const, text: `turn ${index + 1}` }],
    },
    {
      id: `a${index + 1}`,
      role: 'assistant' as const,
      parts: [{ type: 'text' as const, text: `reply ${index + 1}` }],
    },
  ]).flat()
}

function textOf(message: UIMessage | undefined): string {
  return (message?.parts ?? [])
    .filter((part) => part.type === 'text')
    .map((part) => (part as { text: string }).text)
    .join('')
}

const goalConversations: string[] = []
afterEach(async () => {
  for (const id of goalConversations.splice(0)) clearGoal(id)
  for (const stop of [...liveRuns]) await stop()
  liveRuns.clear()
})

describe.skipIf(!isolated)('model-path steering', () => {
  it('sends the selected text again when the provider fails after the first thoughts', async () => {
    const { agent, prompts, send } = fixture({
      script: (call) =>
        call === 0
          ? [
              { type: 'reasoning-start', id: 'r' },
              { type: 'reasoning-delta', id: 'r', delta: 'Let me see.' },
              { type: 'error', error: new Error('Overloaded') },
            ]
          : textParts('4,212 euros'),
    })

    await send('What is the total?', { selectedText: 'TOTAL DUE 4,212' })

    expect(prompts).toHaveLength(2)
    expect(promptTexts(prompts[1]).join()).toContain('TOTAL DUE 4,212')
    expect(agent.messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
    ])
  })

  it('keeps what Roo said during an attempt that failed before its answer', async () => {
    const { agent, conversationId, prompts, runs, send } = fixture({
      script: (call) => {
        if (call > 0) return textParts('4,212 euros')
        runs.activeRun(conversationId)?.tellUser('Careful')
        return [{ type: 'error', error: new Error('Overloaded') }]
      },
    })

    await send('What is the total?', { selectedText: 'TOTAL DUE 4,212' })

    expect(promptTexts(prompts[1]).join()).toContain('TOTAL DUE 4,212')
    expect(agent.messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
    ])
    expect(textOf(agent.messages[1])).toContain('4,212 euros')
    expect(textOf(agent.messages[1]).split('Careful')).toHaveLength(2)
  })

  it('puts a steer after the latest message of the current turn, exactly once, in the prompt and in history', async () => {
    let conversationId = ''
    let runs!: ConversationRuns
    const f = fixture({
      history: priorTurns(4),
      script: (call) => (call < 2 ? toolParts() : textParts('all done')),
      onTool: (call) => {
        if (call === 1) runs.enqueueSteer(conversationId, 'use the cheaper one')
      },
    })
    conversationId = f.conversationId
    runs = f.runs

    await f.send('turn 5')

    expect(f.prompts).toHaveLength(3)
    for (const prompt of f.prompts.slice(1)) {
      const texts = promptTexts(prompt)
      // Once per step: the SDK carries the previous step's prompt forward.
      expect(
        texts.filter((text) => text === 'use the cheaper one'),
      ).toHaveLength(1)
      // After this turn's own message, not after turn 1.
      const steerAt = texts.indexOf('use the cheaper one')
      const turnAt = texts.findIndex((text) => text.includes('turn 5'))
      expect(turnAt).toBeGreaterThan(0)
      expect(steerAt).toBeGreaterThan(turnAt)
    }
    // Delivered when it arrived: after the first tool result.
    const second = f.prompts[1] ?? []
    expect(second.at(-1)?.role).toBe('user')
    expect(second.at(-2)?.role).toBe('tool')

    const history = f.agent.messages
    const turnIndex = history.findIndex((m) => textOf(m) === 'turn 5')
    expect(turnIndex).toBe(8)
    expect(textOf(history[turnIndex + 1])).toBe('use the cheaper one')
    expect(history[turnIndex + 2]?.role).toBe('assistant')
    expect(history.at(-1)?.role).toBe('assistant')
  })

  it('says which tab a steer came from and goes on from there', async () => {
    const tab = (id: number, pageId: number) => ({
      windowId: 1,
      activeTab: { id, pageId, url: `https://tab-${id}.test/`, title: 'T' },
    })
    const f = fixture({
      script: (call) => (call < 3 ? toolParts() : textParts('all done')),
      onTool: (call) => {
        const queue = (text: string, from?: object) =>
          f.runs.enqueueSteer(f.conversationId, text, undefined, from)
        if (call === 1) queue('do it on this page', tab(102, 2))
        // From the phone, which has no tab.
        if (call === 2) queue('and hurry')
      },
    })
    await f.send('start', { browserContext: tab(101, 1) })

    const steer = promptTexts(f.prompts[1] ?? []).at(-1)
    expect(steer).toContain('from Tab 102 (Page ID: 2) - "T"')
    expect(steer).toEndWith('\n\ndo it on this page')
    expect(promptTexts(f.prompts[2] ?? []).at(-1)).toBe('and hurry')
    expect(f.activeTabs).toEqual([101, 102])
    // The chat keeps the user's own words.
    expect(f.agent.messages.map(textOf)).toContain('do it on this page')
  })

  it('leaves a scheduled run on its own page', async () => {
    const f = fixture({
      scheduled: true,
      script: (call) => (call === 0 ? toolParts() : textParts('all done')),
      onTool: () => {
        f.runs.enqueueSteer(f.conversationId, 'look here', undefined, {
          activeTab: { id: 102 },
        })
      },
    })
    await f.send('start', { browserContext: { activeTab: { id: 101 } } })
    expect(promptTexts(f.prompts[1] ?? []).at(-1)).toContain('from Tab 102')
    expect(f.activeTabs).toEqual([101])
  })

  it('goes on from the tab of a steer when the provider fails after it', async () => {
    const f = fixture({
      script: (call) =>
        call === 0
          ? toolParts()
          : call === 1
            ? [{ type: 'error', error: new Error('overloaded_error: 529') }]
            : textParts('all done'),
      onTool: () => {
        f.runs.enqueueSteer(f.conversationId, 'do it here', undefined, {
          windowId: 1,
          activeTab: { id: 102 },
        })
      },
    })
    await f.send('start', { browserContext: { activeTab: { id: 101 } } })
    expect(f.prompts.length).toBeGreaterThan(2)
    expect(f.activeTabs).toEqual([101, 102, 102])
  })

  it('keeps a message queued at Stop as an undelivered note and tells the next turn', async () => {
    let streaming!: () => void
    const started = new Promise<void>((resolve) => {
      streaming = resolve
    })
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const f = fixture({
      script: () => textParts('working on it'),
      hold: (call) => {
        if (call !== 0) return undefined
        streaming()
        return held
      },
    })
    const conversationId = f.conversationId

    const first = f.send('open the dashboard')
    await started
    const queued = f.runs.enqueueSteer(conversationId, 'and export it')
    if (!queued) throw new Error('steer was not accepted')
    await f.service.stop(conversationId)
    release()
    await first
    await new Promise((resolve) => setTimeout(resolve, 5))

    const note = f.agent.messages.find((m) => m.id === queued.id)
    expect(note?.metadata).toEqual({
      undeliveredSteer: true,
      undeliveredReason: 'stopped',
    })
    expect(textOf(note)).toBe('and export it')
    expect(
      f.runs
        .getSnapshot(conversationId)
        ?.messages.some((m) => m.id === queued.id),
    ).toBe(true)

    await f.send('try again')
    const last = promptTexts(f.prompts.at(-1) ?? [])
    expect(last.some((text) => text.includes('Not delivered'))).toBe(true)
    // History keeps the user's own words, still marked.
    const kept = f.agent.messages.find((m) => m.id === queued.id)
    expect(textOf(kept)).toBe('and export it')
    expect(kept?.metadata).toEqual({
      undeliveredSteer: true,
      undeliveredReason: 'stopped',
    })
  })
})

describe.skipIf(!isolated)('model-path steer now', () => {
  it('cuts a running tool short and answers the steer in the next turn of the same run', async () => {
    let conversationId = ''
    let runs!: ConversationRuns
    let outcome: string | undefined
    let runIdDuringTool: string | undefined
    const f = fixture({
      script: (call) =>
        call === 0 ? toolParts() : textParts('switched to the cheaper one'),
      onTool: async (call) => {
        if (call !== 1) return
        runIdDuringTool = runs.getSnapshot(conversationId)?.runId
        runs.enqueueSteer(conversationId, 'use the cheaper one')
        outcome = runs.interruptTurn(conversationId)
        // The tool notices the abort the way a real one does.
        await new Promise((resolve) => setTimeout(resolve, 10))
      },
    })
    conversationId = f.conversationId
    runs = f.runs

    const body = await f.send('compare the prices')

    expect(outcome).toBe('interrupted')
    // No error card, no stopped-run marker: the run simply went on.
    expect(body).not.toContain('"type":"error"')
    expect(body).not.toContain('"type":"abort"')
    expect(body.match(/"type":"start"/g)).toHaveLength(1)
    expect(runs.getSnapshot(conversationId)).toMatchObject({
      runId: runIdDuringTool,
      status: 'completed',
    })

    // Two model calls: the interrupted step, then the steer's turn. The
    // second prompt is valid: the cut-off tool call has a result, and the
    // steer is the last user message, exactly once.
    expect(f.prompts).toHaveLength(2)
    const second = f.prompts[1] ?? []
    expect(second.map((message) => message.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
      'user',
    ])
    expect(
      promptTexts(second).filter((text) =>
        text.includes('use the cheaper one'),
      ),
    ).toHaveLength(1)
    expect(promptTexts(second).at(-1)).toContain('use the cheaper one')
    // The turn still works on the first message too, so it must not lose it.
    expect(f.agent.turnMessages).toBe(2)

    const history = f.agent.messages
    expect(history.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
    ])
    const toolPart = history[1]?.parts.find((part) =>
      part.type.startsWith('tool-'),
    ) as { state?: string; errorText?: string } | undefined
    expect(toolPart?.state).toBe('output-error')
    expect(toolPart?.errorText).toBe(STOPPED_TOOL_ERROR_TEXT)
    expect(textOf(history[2])).toBe('use the cheaper one')
    expect(textOf(history[3])).toBe('switched to the cheaper one')
  })

  it('keeps the partial reply when the steer interrupts mid-answer', async () => {
    let streaming!: () => void
    const started = new Promise<void>((resolve) => {
      streaming = resolve
    })
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const f = fixture({
      script: (call) =>
        call === 0
          ? [
              { type: 'text-start', id: 't' },
              { type: 'text-delta', id: 't', delta: 'Comparing the first two' },
              { type: 'text-end', id: 't' },
              {
                type: 'finish',
                finishReason: { unified: 'stop', raw: 'stop' },
                usage,
              },
            ]
          : textParts('ok, only the third'),
      holdAfter: 2,
      hold: (call) => {
        if (call !== 0) return undefined
        streaming()
        return held
      },
    })

    const done = f.send('compare all three')
    await started
    // Let the delta reach the turn's message before the click.
    await new Promise((resolve) => setTimeout(resolve, 5))
    f.runs.enqueueSteer(f.conversationId, 'only look at the third')
    expect(f.runs.interruptTurn(f.conversationId)).toBe('interrupted')
    const body = await done
    release()

    expect(body).not.toContain('"type":"error"')
    expect(f.prompts).toHaveLength(2)
    const second = f.prompts[1] ?? []
    expect(second.map((message) => message.role)).toEqual([
      'system',
      'user',
      'assistant',
      'user',
    ])
    expect(promptTexts(second)[2]).toBe('Comparing the first two')
    expect(promptTexts(second).at(-1)).toContain('only look at the third')
    expect(f.agent.messages.map(textOf)).toEqual([
      'compare all three',
      'Comparing the first two',
      'only look at the third',
      'ok, only the third',
    ])
  })

  it('drops a reply cut off before its first word so the next prompt stays valid', async () => {
    let streaming!: () => void
    const started = new Promise<void>((resolve) => {
      streaming = resolve
    })
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const f = fixture({
      script: (call) =>
        call === 0 ? textParts('never sent') : textParts('ok'),
      hold: (call) => {
        if (call !== 0) return undefined
        streaming()
        return held
      },
    })

    const done = f.send('start')
    await started
    await new Promise((resolve) => setTimeout(resolve, 5))
    f.runs.enqueueSteer(f.conversationId, 'do this instead')
    expect(f.runs.interruptTurn(f.conversationId)).toBe('interrupted')
    await done
    release()

    const second = f.prompts[1] ?? []
    // No empty assistant text block, which strict providers reject.
    expect(
      second.some(
        (message) =>
          message.role === 'assistant' &&
          promptTexts([message]).some((text) => text === ''),
      ),
    ).toBe(false)
    expect(promptTexts(second).at(-1)).toContain('do this instead')
  })
})

describe.skipIf(!isolated)('model-path scheduled task', () => {
  it('keeps the steps of its own text when a message is steered in', async () => {
    const f = fixture({
      scheduled: true,
      script: (call) => (call === 0 ? toolParts() : textParts('ok')),
      onTool: () => {
        f.runs.enqueueSteer(f.conversationId, 'and delete that mail')
        f.runs.interruptTurn(f.conversationId)
      },
    })
    await f.send('check my inbox')

    expect(f.prompts).toHaveLength(2)
    expect(actionCacheRecorder.scheduledScope(f.conversationId)).toEqual(
      scheduleScope('check my inbox'),
    )
  })
})

describe.skipIf(!isolated)('model-path goal', () => {
  it('reads the current goal at every step instead of freezing it into the session', async () => {
    let conversationId = ''
    const f = fixture({
      script: (call) => {
        if (call === 0) return toolParts()
        if (call === 1) {
          // The goal was cleared mid-turn: the next step must not see it.
          return textParts('progress')
        }
        return textParts('unused')
      },
      onTool: () => {
        clearGoal(conversationId)
      },
    })
    conversationId = f.conversationId
    goalConversations.push(conversationId)
    setGoal(conversationId, 'export invoices')

    await f.send('start')

    expect(f.systems[0]).toContain('<goal>export invoices</goal>')
    expect(f.systems[1]).not.toContain('<goal>')
    expect(f.prompts).toHaveLength(2)
  })

  it('picks up a goal set while the turn runs and keeps going until it ends', async () => {
    let conversationId = ''
    const f = fixture({
      script: (call) => {
        if (call === 0) return toolParts()
        if (call === 1) return textParts('first pass')
        finishGoal(conversationId, 'complete', 'done')
        return textParts('finished')
      },
      onTool: () => {
        setGoal(conversationId, 'collect every listing')
      },
    })
    conversationId = f.conversationId
    goalConversations.push(conversationId)

    await f.send('look at the listings')

    expect(f.systems[0]).not.toContain('<goal>')
    expect(f.systems[1]).toContain('<goal>collect every listing</goal>')
    // The run did not stop at the end of the user's turn: it continued.
    expect(f.prompts).toHaveLength(3)
    expect(getGoal(conversationId)?.status).toBe('complete')
  })

  it('uses the replaced goal text, not the one the session was built with', async () => {
    let conversationId = ''
    const f = fixture({
      script: (call) => {
        if (call === 0) return toolParts()
        finishGoal(conversationId, 'complete')
        return textParts('ok')
      },
      onTool: () => {
        setGoal(conversationId, 'new objective')
      },
    })
    conversationId = f.conversationId
    goalConversations.push(conversationId)
    setGoal(conversationId, 'old objective')

    await f.send('go')

    expect(f.systems[0]).toContain('old objective')
    expect(f.systems[1]).toContain('new objective')
    expect(f.systems[1]).not.toContain('old objective')
  })
})
