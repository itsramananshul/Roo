/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Runs that keep going without a panel and survive a restart: the client
 * stream is only a view, progress is saved after each step, and a run left
 * `running` is resumed once on startup within its bounds.
 */

import { describe, expect, it, mock } from 'bun:test'
import type { UIMessage, UIMessageChunk } from 'ai'
import * as _ai from 'ai'
import type {
  BeginRunInput,
  RunStateRecord,
  RunStateStore,
} from '../../../src/lib/conversations/run-state-store'

interface FakeStream {
  stream: ReadableStream<UIMessageChunk>
  push(chunk: UIMessageChunk): void
  close(): void
}

interface AgentStreamCall {
  uiMessages: UIMessage[]
  onFinish(args: { messages: UIMessage[]; isAborted: boolean }): Promise<void>
  stream: FakeStream
}

const agentStreamCalls: AgentStreamCall[] = []

function fakeStream(): FakeStream {
  let controller!: ReadableStreamDefaultController<UIMessageChunk>
  let closed = false
  const stream = new ReadableStream<UIMessageChunk>({
    start(c) {
      controller = c
    },
    cancel() {
      closed = true
    },
  })
  return {
    stream,
    push: (chunk) => {
      if (!closed) controller.enqueue(chunk)
    },
    close: () => {
      if (closed) return
      closed = true
      controller.close()
    },
  }
}

const createAgentUIStreamSpy = mock(
  async (options: Omit<AgentStreamCall, 'stream'>) => {
    const call = { ...options, stream: fakeStream() }
    agentStreamCalls.push(call)
    return call.stream.stream
  },
)

mock.module('ai', () => ({
  ..._ai,
  createAgentUIStream: createAgentUIStreamSpy,
}))

function createFakeAgent() {
  const agent = {
    toolLoopAgent: {},
    toolNames: new Set<string>(),
    messages: [] as UIMessage[],
    appended: [] as string[],
    appendUserMessage(text: string) {
      agent.appended.push(text)
      agent.messages.push({
        id: crypto.randomUUID(),
        role: 'user',
        parts: [{ type: 'text', text }],
      })
    },
    dispose: mock(async () => {}),
  }
  return agent
}

let agentToReturn: ReturnType<typeof createFakeAgent> | undefined

mock.module('../../../src/agent/ai-sdk-agent', () => ({
  AiSdkAgent: {
    create: mock(async () => {
      if (!agentToReturn) throw new Error('No fake agent configured')
      return agentToReturn
    }),
  },
}))

import * as llmConfigModule from '../../../src/lib/clients/llm/config'

mock.module('../../../src/lib/clients/llm/config', () => ({
  ...llmConfigModule,
  resolveLLMConfig: mock(async () => ({
    provider: 'openai',
    providerId: 'provider-1',
    model: 'gpt-5',
    apiKey: 'sk-secret',
  })),
}))

mock.module('../../../src/lib/logger', () => ({
  logger: {
    error: mock(() => {}),
    info: mock(() => {}),
    warn: mock(() => {}),
    debug: mock(() => {}),
  },
}))

const { ChatService } = await import('../../../src/api/services/chat-service')
const { RUN_RECOVERY_LIMITS } = await import(
  '../../../src/api/services/run-recovery'
)

const AGENT_ID = '4a815af8-7555-4d65-b789-3be98f567a2d'

function createSessionStore() {
  const sessions = new Map<string, unknown>()
  return {
    get: (id: string) => sessions.get(id),
    set: (id: string, session: unknown) => sessions.set(id, session),
    remove: (id: string) => sessions.delete(id),
    delete: async (id: string) => sessions.delete(id),
    count: () => sessions.size,
  }
}

/** An in-memory run-state store with the same semantics as the SQLite one. */
function createRunStates(initial: RunStateRecord[] = []) {
  const rows = new Map(initial.map((row) => [row.conversationId, { ...row }]))
  const begins: BeginRunInput[] = []
  const store: RunStateStore = {
    async begin(input) {
      begins.push(input)
      rows.set(input.conversationId, {
        ...input,
        status: 'running',
        updatedAt: Date.now(),
      })
    },
    async settle(conversationId, runId, status) {
      const row = rows.get(conversationId)
      if (row?.runId === runId) row.status = status
    },
    async abandon(conversationId, runId, reason) {
      const row = rows.get(conversationId)
      if (row?.runId !== runId) return
      row.status = 'abandoned'
      row.abandonedReason = reason
    },
    async listRunning() {
      return [...rows.values()].filter((row) => row.status === 'running')
    },
    async get(conversationId) {
      return rows.get(conversationId)
    },
    async delete(conversationId) {
      rows.delete(conversationId)
    },
  }
  return { store, rows, begins }
}

function createConversationStore(
  stored: Map<
    string,
    { messages: UIMessage[]; targetType: string }
  > = new Map(),
) {
  const saves: { id: string; messages: UIMessage[]; targetType: string }[] = []
  return {
    saves,
    get: mock(async (id: string) => {
      const row = stored.get(id)
      return row
        ? {
            id,
            ...row,
            agentId: row.targetType === 'browseros' ? undefined : AGENT_ID,
            lastMessagedAt: 1,
            createdAt: 1,
            updatedAt: 1,
          }
        : null
    }),
    save: mock(
      async (input: {
        id: string
        messages: UIMessage[]
        targetType: string
      }) => {
        saves.push({ ...input, messages: structuredClone(input.messages) })
        stored.set(input.id, {
          messages: structuredClone(input.messages),
          targetType: input.targetType,
        })
        return {
          id: input.id,
          targetType: input.targetType,
          lastMessagedAt: 1,
          createdAt: 1,
          updatedAt: 1,
        }
      },
    ),
  }
}

function createService(
  options: {
    runStates?: RunStateStore
    conversationStore?: ReturnType<typeof createConversationStore>
    pages?: { tabId: number; windowId: number; url: string; title: string }[]
    acpRuntime?: unknown
  } = {},
) {
  return new ChatService({
    sessionStore: createSessionStore() as never,
    browser: {
      resolveTabIds: mock(async () => new Map<number, number>()),
      listPages: mock(async () => options.pages ?? []),
      closePage: mock(async () => {}),
    } as never,
    browserMcp: {
      createLease: mock(() => ({
        token: 'lease',
        updateBrowserContext: mock(() => {}),
        updateTurn: mock(() => {}),
        revoke: mock(() => {}),
      })),
    } as never,
    serverPort: 9100,
    conversationStore: (options.conversationStore ??
      createConversationStore()) as never,
    runStates: options.runStates ?? createRunStates().store,
    memory: { retrieve: async () => undefined, learn: async () => {} },
    acpAgentStore: {
      get: mock(async () => ({
        id: AGENT_ID,
        name: 'Claude Code',
        type: 'claude' as const,
        workingDirectory: '/agent/default',
        createdAt: 1,
        updatedAt: 1,
      })),
    },
    acpRuntime: options.acpRuntime as never,
  })
}

function nativeRequest(conversationId: string, message: string) {
  return {
    target: { type: 'browseros', providerId: 'provider-1' },
    provider: 'openai',
    model: 'gpt-5',
    apiKey: 'sk-secret',
    conversationId,
    message,
    isScheduledTask: false,
    mode: 'agent',
    origin: 'sidepanel',
    memoryEnabled: false,
    browserContext: {
      windowId: 1,
      activeTab: { id: 7, url: 'https://shop.test', title: 'Shop' },
    },
  }
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function readAll(
  stream: ReadableStream<UIMessageChunk>,
): Promise<UIMessageChunk[]> {
  const out: UIMessageChunk[] = []
  for await (const chunk of stream) out.push(chunk)
  return out
}

const STEP_ONE: UIMessageChunk[] = [
  { type: 'start', messageId: 'assistant-1' },
  { type: 'start-step' },
  { type: 'text-start', id: 't1' },
  { type: 'text-delta', id: 't1', delta: 'Opened the cart.' },
  { type: 'text-end', id: 't1' },
  { type: 'finish-step' },
]

async function finishTurn(call: AgentStreamCall, text: string): Promise<void> {
  call.stream.push({ type: 'start-step' })
  call.stream.push({ type: 'text-start', id: 't2' })
  call.stream.push({ type: 'text-delta', id: 't2', delta: text })
  call.stream.push({ type: 'text-end', id: 't2' })
  call.stream.push({ type: 'finish-step' })
  call.stream.push({ type: 'finish', finishReason: 'stop' })
  await call.onFinish({
    messages: [
      ...call.uiMessages,
      {
        id: 'assistant-1',
        role: 'assistant',
        parts: [
          { type: 'text', text: 'Opened the cart.' },
          { type: 'text', text },
        ],
      },
    ],
    isAborted: false,
  })
  call.stream.close()
}

describe('ChatService background runs', () => {
  it('keeps running after the panel stream is cancelled and replays to a new viewer', async () => {
    agentStreamCalls.length = 0
    agentToReturn = createFakeAgent()
    const runStates = createRunStates()
    const service = createService({ runStates: runStates.store })
    const conversationId = crypto.randomUUID()

    const response = await service.processMessage(
      nativeRequest(conversationId, 'check out my cart') as never,
      new AbortController().signal,
    )
    const call = agentStreamCalls[0]
    if (!call) throw new Error('turn did not start')
    // The side panel closes: its HTTP stream is cancelled.
    await response.body?.cancel()

    for (const chunk of STEP_ONE) call.stream.push(chunk)
    await finishTurn(call, 'Checked out.')

    await waitFor(
      () => service.runningConversationIds().length === 0,
      'the run to finish',
    )
    // The run finished on its own, not as stopped.
    expect((await service.getRunSnapshot(conversationId))?.status).toBe(
      'completed',
    )
    expect(runStates.rows.get(conversationId)?.status).toBe('completed')

    // A reopened panel re-attaches and receives everything it missed.
    const replay = service.subscribe(conversationId)
    if (!replay) throw new Error('no replay stream')
    const chunks = await readAll(replay)
    const text = chunks
      .filter((chunk) => chunk.type === 'text-delta')
      .map((chunk) => (chunk as { delta: string }).delta)
      .join('')
    expect(text).toBe('Opened the cart.Checked out.')
  })

  it('lets a new viewer attach to a run that is still in progress', async () => {
    agentStreamCalls.length = 0
    agentToReturn = createFakeAgent()
    const service = createService()
    const conversationId = crypto.randomUUID()
    const response = await service.processMessage(
      nativeRequest(conversationId, 'compare prices') as never,
      new AbortController().signal,
    )
    await response.body?.cancel()
    const call = agentStreamCalls[0]
    if (!call) throw new Error('turn did not start')
    for (const chunk of STEP_ONE) call.stream.push(chunk)

    const snapshot = await service.getRunSnapshot(conversationId)
    expect(snapshot?.status).toBe('running')
    const live = service.subscribe(conversationId, snapshot?.runId)
    if (!live) throw new Error('no live stream')
    const reading = readAll(live)
    await finishTurn(call, 'Cheapest is B.')
    const chunks = await reading
    expect(chunks.at(-1)?.type).toBe('finish')
    expect(
      chunks.filter((chunk) => chunk.type === 'text-delta').length,
    ).toBeGreaterThanOrEqual(2)
  })

  it('stops only on an explicit stop, which is recorded so it is never resumed', async () => {
    agentStreamCalls.length = 0
    agentToReturn = createFakeAgent()
    const runStates = createRunStates()
    const service = createService({ runStates: runStates.store })
    const conversationId = crypto.randomUUID()
    const response = await service.processMessage(
      nativeRequest(conversationId, 'book a table') as never,
      new AbortController().signal,
    )
    await response.body?.cancel()
    expect(service.runningConversationIds()).toEqual([conversationId])
    expect(runStates.rows.get(conversationId)?.status).toBe('running')

    expect(await service.stop(conversationId)).toBe(true)
    await waitFor(
      () => runStates.rows.get(conversationId)?.status === 'aborted',
      'the stop to be recorded',
    )
    const result = await service.resumeInterruptedRuns(async () => {
      throw new Error('must not hydrate a stopped run')
    })
    expect(result).toEqual({ resumed: [], abandoned: [] })
  })
})

describe('ChatService incremental persistence', () => {
  it('saves the conversation after each completed step, then the final turn', async () => {
    agentStreamCalls.length = 0
    agentToReturn = createFakeAgent()
    const runStates = createRunStates()
    const conversationStore = createConversationStore()
    const service = createService({
      runStates: runStates.store,
      conversationStore,
    })
    const conversationId = crypto.randomUUID()
    const response = await service.processMessage(
      nativeRequest(conversationId, 'check out my cart') as never,
      new AbortController().signal,
    )
    await response.body?.cancel()

    // The run is on record before any model work, without credentials.
    const begun = runStates.begins[0]
    expect(begun).toMatchObject({
      conversationId,
      mode: 'native',
      userRequest: 'check out my cart',
      resumeCount: 0,
    })
    expect(JSON.stringify(begun?.request)).not.toContain('sk-secret')

    const call = agentStreamCalls[0]
    if (!call) throw new Error('turn did not start')
    for (const chunk of STEP_ONE) call.stream.push(chunk)
    await waitFor(
      () => conversationStore.saves.length === 1,
      'the step checkpoint',
    )
    const checkpoint = conversationStore.saves[0]
    expect(checkpoint?.targetType).toBe('browseros')
    expect(checkpoint?.messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
    ])
    expect(checkpoint?.messages[1]?.parts).toContainEqual(
      expect.objectContaining({ type: 'text', text: 'Opened the cart.' }),
    )

    await finishTurn(call, 'Checked out.')
    await waitFor(
      () => runStates.rows.get(conversationId)?.status === 'completed',
      'the run to settle',
    )
    // The turn's own save lands last, with the whole reply.
    const last = conversationStore.saves.at(-1)
    const lastAssistant = last?.messages.at(-1)
    expect(lastAssistant?.parts).toContainEqual(
      expect.objectContaining({ text: 'Checked out.' }),
    )
  })

  it('never checkpoints an incognito conversation or records its run', async () => {
    agentStreamCalls.length = 0
    agentToReturn = createFakeAgent()
    const runStates = createRunStates()
    const conversationStore = createConversationStore()
    const service = createService({
      runStates: runStates.store,
      conversationStore,
    })
    const conversationId = crypto.randomUUID()
    await service.processMessage(
      {
        ...nativeRequest(conversationId, 'private'),
        persist: false,
      } as never,
      new AbortController().signal,
    )
    const call = agentStreamCalls[0]
    if (!call) throw new Error('turn did not start')
    for (const chunk of STEP_ONE) call.stream.push(chunk)
    await finishTurn(call, 'done')
    await waitFor(
      () => service.runningConversationIds().length === 0,
      'the run to finish',
    )
    expect(conversationStore.saves).toEqual([])
    expect(runStates.begins).toEqual([])
  })
})

function interruptedRecord(
  conversationId: string,
  overrides: Partial<RunStateRecord> = {},
): RunStateRecord {
  return {
    conversationId,
    runId: crypto.randomUUID(),
    mode: 'native',
    status: 'running',
    userRequest: 'check out my cart',
    request: nativeRequest(conversationId, 'check out my cart'),
    resumeCount: 0,
    startedAt: Date.now() - 60_000,
    updatedAt: Date.now() - 30_000,
    ...overrides,
  }
}

describe('ChatService resume after restart', () => {
  it('resumes an interrupted native run once, with a note, in the same conversation', async () => {
    agentStreamCalls.length = 0
    const agent = createFakeAgent()
    agentToReturn = agent
    const conversationId = crypto.randomUUID()
    const record = interruptedRecord(conversationId)
    const runStates = createRunStates([record])
    const conversationStore = createConversationStore(
      new Map([
        [
          conversationId,
          {
            targetType: 'browseros',
            messages: [
              {
                id: 'u1',
                role: 'user',
                parts: [{ type: 'text', text: 'check out my cart' }],
              },
              {
                id: 'a1',
                role: 'assistant',
                parts: [{ type: 'text', text: 'Opened the cart.' }],
              },
            ],
          },
        ],
      ]),
    )
    // Only tab 7 survived the browser restart; window 1 did not.
    const service = createService({
      runStates: runStates.store,
      conversationStore,
      pages: [
        { tabId: 7, windowId: 2, url: 'https://shop.test/cart', title: 'Cart' },
      ],
    })
    const hydrate = mock(async (stored: Record<string, unknown>) => ({
      ok: true as const,
      request: { ...stored, apiKey: 'sk-rehydrated' } as never,
    }))

    const result = await service.resumeInterruptedRuns(hydrate)
    expect(result).toEqual({ resumed: [conversationId], abandoned: [] })

    // Continued from the saved history, with the note as the next message.
    expect(agent.messages.map((message) => message.id).slice(0, 2)).toEqual([
      'u1',
      'a1',
    ])
    const note = agent.messages[2]
    expect(note?.role).toBe('user')
    expect(note?.metadata).toEqual({ runResumed: true })
    expect(agent.appended[0]).toContain('Roo restarted')
    expect(agent.appended[0]).toContain('check out my cart')
    expect(agent.appended[0]).toContain('re-check the current state')

    // Bounded: the new record carries the resume and the original start.
    const begun = runStates.begins.at(-1)
    expect(begun).toMatchObject({
      conversationId,
      resumeCount: 1,
      startedAt: record.startedAt,
      userRequest: 'check out my cart',
    })
    // A resumed run opens no panel and takes no window that is gone.
    const assignments = service.subscribePanelAssignments().getReader()
    const { value } = await assignments.read()
    await assignments.cancel()
    expect(value?.assignments).toEqual([])
    const call = agentStreamCalls[0]
    expect(call).toBeDefined()

    // A second startup while it runs does not resume it twice.
    const again = await service.resumeInterruptedRuns(hydrate)
    expect(again.resumed).toEqual([])
    if (call) await finishTurn(call, 'Checked out.')
    await waitFor(
      () => runStates.rows.get(conversationId)?.status === 'completed',
      'the resumed run to finish',
    )
  })

  it('abandons runs past the bounds and says so in the conversation', async () => {
    const tooOld = crypto.randomUUID()
    const resumedTwice = crypto.randomUUID()
    const lostProvider = crypto.randomUUID()
    const runStates = createRunStates([
      interruptedRecord(tooOld, {
        startedAt: Date.now() - RUN_RECOVERY_LIMITS.MAX_AGE_MS - 1,
      }),
      interruptedRecord(resumedTwice, {
        resumeCount: RUN_RECOVERY_LIMITS.MAX_AUTO_RESUMES,
      }),
      interruptedRecord(lostProvider),
    ])
    const conversationStore = createConversationStore()
    const service = createService({
      runStates: runStates.store,
      conversationStore,
    })

    const result = await service.resumeInterruptedRuns(async () => ({
      ok: false,
      reason: 'provider_unavailable',
    }))

    expect(result.resumed).toEqual([])
    expect(result.abandoned).toEqual(
      expect.arrayContaining([
        { conversationId: tooOld, reason: 'too_old' },
        { conversationId: resumedTwice, reason: 'resume_limit' },
        { conversationId: lostProvider, reason: 'provider_unavailable' },
      ]),
    )
    for (const id of [tooOld, resumedTwice, lostProvider]) {
      expect(runStates.rows.get(id)?.status).toBe('abandoned')
    }
    expect(runStates.rows.get(tooOld)?.abandonedReason).toBe('too_old')
    // Each conversation shows what happened, after the request it lost.
    const note = conversationStore.saves.find(
      (save) => save.id === resumedTwice,
    )
    expect(note?.messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
    ])
    expect(note?.messages[1]?.metadata).toEqual({
      runAbandoned: 'resume_limit',
    })
    expect(service.runningConversationIds()).toEqual([])
    // Nothing is left to resume on the next start.
    expect(await runStates.store.listRunning()).toEqual([])
  })
})

describe('ChatService ACP resume', () => {
  it('resumes an interrupted ACP run with the note marked as a resume', async () => {
    const conversationId = crypto.randomUUID()
    const inputs: { messages: UIMessage[] }[] = []
    const acpRuntime = {
      async stream(input: {
        messages: UIMessage[]
        onFinish?: (args: {
          messages: UIMessage[]
          isAborted: boolean
        }) => Promise<void>
      }) {
        inputs.push(input)
        await input.onFinish?.({
          messages: [
            ...input.messages,
            {
              id: 'acp-reply',
              role: 'assistant',
              parts: [{ type: 'text', text: 'Back on it.' }],
            },
          ],
          isAborted: false,
        })
        return new ReadableStream<UIMessageChunk>({
          start(controller) {
            controller.enqueue({ type: 'finish', finishReason: 'stop' })
            controller.close()
          },
        })
      },
      warm: async () => {},
      close: async () => true,
    }
    const request = {
      target: { type: 'claude', agentId: AGENT_ID },
      conversationId,
      message: 'refactor the parser',
      isScheduledTask: false,
      mode: 'agent',
      origin: 'sidepanel',
      memoryEnabled: false,
    }
    const runStates = createRunStates([
      interruptedRecord(conversationId, {
        mode: 'acp',
        userRequest: 'refactor the parser',
        request,
      }),
    ])
    const conversationStore = createConversationStore()
    const service = createService({
      runStates: runStates.store,
      conversationStore,
      acpRuntime,
    })

    const result = await service.resumeInterruptedRuns(async (stored) => ({
      ok: true,
      request: stored as never,
    }))
    expect(result.resumed).toEqual([conversationId])
    const sent = inputs[0]?.messages.at(-1)
    expect(sent?.metadata).toEqual({ runResumed: true })
    expect(
      sent?.parts.some(
        (part) => part.type === 'text' && part.text.includes('Roo restarted'),
      ),
    ).toBe(true)
    await waitFor(
      () => runStates.rows.get(conversationId)?.status === 'completed',
      'the resumed ACP run to finish',
    )
    expect(runStates.begins.at(-1)).toMatchObject({
      mode: 'acp',
      resumeCount: 1,
    })
  })
})
