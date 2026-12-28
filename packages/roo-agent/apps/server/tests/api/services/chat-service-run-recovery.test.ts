/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Runs that keep going without a panel and survive a restart: the client
 * stream is only a view, progress is saved after each step, and a run left
 * `running` is resumed once on startup within its bounds.
 */

import { describe, expect, it, mock, setSystemTime, spyOn } from 'bun:test'
import { AcpxError } from '@roo/acpx-ai-provider'
import { tabOwnershipOf } from '@roo/browser-core/core/tab-ownership'
import { serializeChatError } from '@roo/shared/schemas/chat-error'
import type { UIMessage, UIMessageChunk } from 'ai'
import * as _ai from 'ai'
import { clearGoal, getGoal, setGoal } from '../../../src/agent/goals'
import { askUserBroker } from '../../../src/lib/ask-user/ask-user-broker'
import type {
  BeginRunInput,
  RunProgress,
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
    customMcpToolsChanged: mock(async () => false),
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
import { logger } from '../../../src/lib/logger'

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
  /** Every row that ever existed, by conversation, so settled ones can be checked. */
  const finished: string[] = []
  const progress: { conversationId: string; progress: RunProgress }[] = []
  const store: RunStateStore = {
    async begin(input) {
      begins.push(input)
      rows.set(input.conversationId, {
        ...input,
        progress: input.progress ?? { saved: false, tabs: [] },
        status: 'running',
        updatedAt: Date.now(),
      })
    },
    async updateProgress(conversationId, runId, next) {
      const row = rows.get(conversationId)
      if (row?.runId !== runId) return
      row.progress = next
      progress.push({ conversationId, progress: next })
    },
    async finish(conversationId, runId) {
      if (rows.get(conversationId)?.runId !== runId) return
      rows.delete(conversationId)
      finished.push(conversationId)
    },
    async deleteSettled() {
      for (const [id, row] of rows)
        if (row.status !== 'running') rows.delete(id)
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
  return { store, rows, begins, finished, progress }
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
    delete: async (id: string) => stored.delete(id),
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
    getAccessMode: async (id: string) => (stored.has(id) ? null : undefined),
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
    /** A browser session object, so tab ownership is tracked. */
    session?: object
    memory?: {
      retrieve: (...args: unknown[]) => Promise<undefined>
      learn: (...args: unknown[]) => Promise<void>
    }
  } = {},
) {
  return new ChatService({
    sessionStore: createSessionStore() as never,
    browser: {
      resolveTabIds: mock(async () => new Map<number, number>()),
      listPages: mock(async () => options.pages ?? []),
      closePage: mock(async () => {}),
      ...(options.session && { session: options.session }),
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
    memory: options.memory ?? {
      retrieve: async () => undefined,
      learn: async () => {},
    },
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

/** Like waitFor, for steps behind a retry backoff (about a second). */
async function waitLong(check: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

const RATE_LIMITED = serializeChatError({
  code: 'rate_limited',
  title: 'Rate limited',
  message: 'Slow down',
  retryable: true,
})

function userMessages(messages: UIMessage[]): UIMessage[] {
  return messages.filter((message) => message.role === 'user')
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
    // A settled run keeps no record (and so no stored request).
    await waitFor(
      () => runStates.finished.includes(conversationId),
      'the run record to be removed',
    )
    expect(runStates.rows.has(conversationId)).toBe(false)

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
      () => !runStates.rows.has(conversationId),
      'the stopped run record to be removed',
    )
    const result = await service.resumeInterruptedRuns(async () => {
      throw new Error('must not hydrate a stopped run')
    })
    expect(result).toEqual({ resumed: [], abandoned: [], discarded: [] })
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
    // What the user wrote is saved before the model answers.
    expect(
      conversationStore.saves.at(-1)?.messages.map((message) => message.role),
    ).toEqual(['user'])
    const savedBefore = conversationStore.saves.length
    for (const chunk of STEP_ONE) call.stream.push(chunk)
    await waitFor(
      () => conversationStore.saves.length === savedBefore + 1,
      'the step checkpoint',
    )
    const checkpoint = conversationStore.saves.at(-1)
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
      () => runStates.finished.includes(conversationId),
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
    progress: { saved: false, tabs: [] },
    resumeCount: 0,
    startedAt: Date.now() - 60_000,
    updatedAt: Date.now() - 30_000,
    ...overrides,
  }
}

describe('ChatService resume after restart', () => {
  it('leaves a note about a cut-off download question in its chat', async () => {
    const conversationId = crypto.randomUUID()
    const saved = new Map([
      [
        conversationId,
        {
          targetType: 'browseros' as const,
          messages: [
            {
              id: 'u1',
              role: 'user' as const,
              parts: [{ type: 'text' as const, text: 'get the installer' }],
            },
          ],
        },
      ],
    ])
    const conversationStore = createConversationStore(saved)
    const service = createService({
      runStates: createRunStates([]).store,
      conversationStore,
    })
    const left: boolean[] = []
    Object.assign(service['deps'].browserMcp, {
      tellAboutCutOffDownloads: async (
        tell: (conversationId: string, text: string) => Promise<boolean>,
      ) => {
        left.push(await tell(conversationId, 'Roo was asking about a file'))
        left.push(await tell(crypto.randomUUID(), 'a deleted chat'))
      },
    })
    await service.resumeInterruptedRuns(async () => ({
      ok: false,
      reason: 'invalid_request',
    }))
    expect(left).toEqual([true, false])
    expect(conversationStore.save).toHaveBeenCalledTimes(1)
    const messages = conversationStore.save.mock.calls[0][0].messages
    expect(messages.map(({ role }) => role)).toEqual(['user', 'assistant'])
    expect(JSON.stringify(messages[1])).toContain('asking about a file')
  })

  it('resumes an interrupted native run once, with a note, in the same conversation', async () => {
    agentStreamCalls.length = 0
    const agent = createFakeAgent()
    agentToReturn = agent
    const conversationId = crypto.randomUUID()
    // Its first step was saved, so the request is in the history.
    const record = interruptedRecord(conversationId, {
      progress: { saved: true, tabs: [] },
    })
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
    expect(result).toEqual({
      resumed: [conversationId],
      abandoned: [],
      discarded: [],
    })
    // The whole chat is read where its messages are needed, not each time Roo
    // looks whether it was deleted meanwhile.
    expect(conversationStore.get.mock.calls.length).toBe(3)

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
      () => !runStates.rows.has(conversationId),
      'the resumed run to finish',
    )
  })

  it('carries a follow-up request through any number of resumes until a step is saved', async () => {
    const conversationId = crypto.randomUUID()
    // An earlier turn is saved; the follow-up was cut off before its first
    // step, so the conversation exists but does not hold its request.
    const earlier = () =>
      createConversationStore(
        new Map([
          [
            conversationId,
            {
              targetType: 'browseros',
              messages: [
                {
                  id: 'u0',
                  role: 'user',
                  parts: [{ type: 'text', text: 'open my invoices' }],
                },
                {
                  id: 'a0',
                  role: 'assistant',
                  parts: [{ type: 'text', text: 'Opened them.' }],
                },
              ],
            },
          ],
        ]),
      )
    const hydrate = async (stored: Record<string, unknown>) => ({
      ok: true as const,
      request: stored as never,
    })
    const resumeOnce = async (record: RunStateRecord) => {
      agentStreamCalls.length = 0
      const agent = createFakeAgent()
      agentToReturn = agent
      const runStates = createRunStates([record])
      const service = createService({
        runStates: runStates.store,
        conversationStore: earlier(),
      })
      expect((await service.resumeInterruptedRuns(hydrate)).resumed).toEqual([
        conversationId,
      ])
      const note = userMessages(agent.messages).at(-1)
      const begun = runStates.begins.at(-1)
      if (!begun) throw new Error('the resume did not begin a run')
      // Killed again: the next start reads back what this one recorded.
      const next: RunStateRecord = {
        ...begun,
        progress: begun.progress ?? { saved: false, tabs: [] },
        status: 'running',
        updatedAt: Date.now(),
      }
      const call = agentStreamCalls[0]
      if (call) await finishTurn(call, 'Paid.')
      await waitFor(
        () => !runStates.rows.has(conversationId),
        'the resumed run to finish',
      )
      return { metadata: note?.metadata, next }
    }

    const first = await resumeOnce(
      interruptedRecord(conversationId, {
        userRequest: 'pay the invoice',
        request: {
          ...nativeRequest(conversationId, 'pay the invoice'),
          messageId: 'panel-1',
        },
        progress: { saved: false, requestSaved: false, tabs: [] },
      }),
    )
    expect(first.metadata).toEqual({
      runResumed: true,
      request: 'pay the invoice',
      requestId: 'panel-1',
    })
    // The existing conversation counts as saved, but not as holding the
    // request.
    expect(first.next.progress).toMatchObject({
      saved: true,
      requestSaved: false,
    })

    // Interrupted again before the resumed turn saved a step.
    const second = await resumeOnce(first.next)
    expect(second.metadata).toEqual({
      runResumed: true,
      request: 'pay the invoice',
      requestId: 'panel-1',
    })
    expect(second.next.userRequest).toBe('pay the invoice')

    // Once a resumed turn saved a step, its note holds the request, so the
    // next resume does not show it again.
    const third = await resumeOnce({
      ...second.next,
      progress: {
        ...second.next.progress,
        requestSaved: true,
        stepsSinceResume: 1,
      },
    })
    expect(third.metadata).toEqual({ runResumed: true, takesOver: 'panel-1' })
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

    setGoal(tooOld, 'collect all listings', { persist: false })
    const result = await service.resumeInterruptedRuns(async () => ({
      ok: false,
      reason: 'provider_unavailable',
    }))

    // Nothing works on it any more, so the next message must not go on with it.
    expect(getGoal(tooOld)?.status).toBe('paused')
    clearGoal(tooOld)
    expect(result.resumed).toEqual([])
    expect(result.abandoned).toEqual(
      expect.arrayContaining([
        { conversationId: tooOld, reason: 'too_old' },
        { conversationId: resumedTwice, reason: 'resume_limit' },
        { conversationId: lostProvider, reason: 'provider_unavailable' },
      ]),
    )
    // The note in the conversation is the record; the run row goes.
    for (const id of [tooOld, resumedTwice, lostProvider]) {
      expect(runStates.rows.has(id)).toBe(false)
    }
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

describe('ChatService resume that fails to start', () => {
  it('keeps the request of a record saved before message ids existed', async () => {
    const abandoned = crypto.randomUUID()
    const interrupted = crypto.randomUUID()
    const request = (id: string, message: string) => ({
      ...nativeRequest(id, message),
      messageId: undefined,
    })
    const long = `${'word '.repeat(200)}THE END`
    const saved = new Map([
      [
        abandoned,
        {
          targetType: 'browseros',
          messages: [
            {
              id: 'u0',
              role: 'user' as const,
              parts: [{ type: 'text' as const, text: 'earlier' }],
            },
          ],
        },
      ],
    ])
    const conversationStore = createConversationStore(saved)
    const runStates = createRunStates([
      interruptedRecord(abandoned, {
        userRequest: long,
        request: request(abandoned, long),
        startedAt: 1,
        progress: { saved: false, requestSaved: false, tabs: [] },
      }),
      interruptedRecord(interrupted, {
        userRequest: 'book the 9:40 train',
        request: request(interrupted, 'book the 9:40 train'),
        progress: { saved: false, tabs: [] },
      }),
    ])
    const service = createService({
      runStates: runStates.store,
      conversationStore,
    })
    agentStreamCalls.length = 0
    agentToReturn = createFakeAgent()
    const result = await service.resumeInterruptedRuns(async (stored) => ({
      ok: true,
      request: stored as never,
    }))
    expect(result.abandoned.map((entry) => entry.reason)).toEqual(['too_old'])
    const note = conversationStore.saves.find((save) => save.id === abandoned)
    expect(JSON.stringify(note?.messages)).toContain('THE END')
    expect(note?.messages.map((message) => message.role)).toEqual([
      'user',
      'user',
      'assistant',
    ])

    const call = agentStreamCalls[0]
    if (!call) throw new Error('the interrupted run did not resume')
    expect(JSON.stringify(call.uiMessages)).toContain('book the 9:40 train')
    await finishTurn(call, 'Opened the cart.')
    const kept = saved.get(interrupted)
    expect(JSON.stringify(kept?.messages)).toContain('book the 9:40 train')
  })

  it('keeps a request without a message id when a new message arrives first', async () => {
    agentStreamCalls.length = 0
    agentToReturn = createFakeAgent()
    const conversationId = crypto.randomUUID()
    const runStates = createRunStates([
      interruptedRecord(conversationId, {
        userRequest: 'book the 9:40 train',
        request: {
          ...nativeRequest(conversationId, 'book the 9:40 train'),
          messageId: undefined,
        },
        progress: { saved: false, tabs: [] },
      }),
    ])
    const conversationStore = createConversationStore()
    const service = createService({
      runStates: runStates.store,
      conversationStore,
    })
    expect(await service.isAwaitingResume(conversationId)).toBe(true)
    const response = await service.processMessage(
      nativeRequest(conversationId, 'and pick a window seat') as never,
      new AbortController().signal,
    )
    await response.body?.cancel()
    const call = agentStreamCalls[0]
    if (!call) throw new Error('the new message did not start')
    await finishTurn(call, 'Opened the cart.')
    const result = await service.resumeInterruptedRuns(async (stored) => ({
      ok: true,
      request: stored as never,
    }))
    expect(result.resumed).toEqual([])
    expect(JSON.stringify(call.uiMessages)).toContain('book the 9:40 train')
    const saved = JSON.stringify(conversationStore.saves.at(-1)?.messages)
    expect(saved).toContain('book the 9:40 train')
    expect(saved).toContain('and pick a window seat')
  })

  it('keeps the saved conversation and note in the failed run snapshot', async () => {
    agentStreamCalls.length = 0
    agentToReturn = undefined
    const conversationId = crypto.randomUUID()
    const runStates = createRunStates([
      interruptedRecord(conversationId, {
        progress: {
          saved: true,
          tabs: [],
          panelTabs: [{ id: 7, url: 'https://shop.test' }],
        },
      }),
    ])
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
    const service = createService({
      runStates: runStates.store,
      conversationStore,
      pages: [
        { tabId: 7, windowId: 1, url: 'https://shop.test', title: 'Shop' },
      ],
    })
    const result = await service.resumeInterruptedRuns(async (stored) => ({
      ok: true,
      request: stored as never,
    }))
    expect(result.abandoned).toEqual([
      { conversationId, reason: 'resume_failed' },
    ])
    const saved = conversationStore.saves.at(-1)
    expect(saved?.messages).toHaveLength(3)
    expect(JSON.stringify(saved?.messages[2])).toContain(
      'was not resumed automatically',
    )
    const snapshot = await service.getRunSnapshot(conversationId)
    expect(snapshot?.status).toBe('failed')
    expect(snapshot?.messages).toHaveLength(3)
    expect(JSON.stringify(snapshot?.messages)).toContain('Opened the cart.')
    expect(JSON.stringify(snapshot?.messages.at(-1))).toContain(
      'was not resumed automatically',
    )
  })
})

describe('ChatService resume after lost attachments', () => {
  it('tells the agent that attached files and selected text are gone', async () => {
    agentStreamCalls.length = 0
    agentToReturn = createFakeAgent()
    const runStates = createRunStates()
    const conversationId = crypto.randomUUID()
    const conversationStore = createConversationStore()
    const first = createService({
      runStates: runStates.store,
      conversationStore,
    })
    const response = await first.processMessage(
      {
        ...nativeRequest(
          conversationId,
          'Fill in the form from the attached file',
        ),
        attachments: [
          {
            name: 'details.txt',
            mediaType: 'text/plain',
            data: Buffer.from('Name: Alex').toString('base64'),
          },
        ],
        selectedText: 'Selected words',
        selectedTextSource: { url: 'https://shop.test', title: 'Shop' },
      } as never,
      new AbortController().signal,
    )
    await response.body?.cancel()
    const original = agentStreamCalls[0]
    if (!original) throw new Error('the first turn did not start')
    expect(JSON.stringify(original.uiMessages)).toContain('Name: Alex')
    expect(JSON.stringify(original.uiMessages)).toContain('Selected words')

    agentStreamCalls.length = 0
    agentToReturn = createFakeAgent()
    const restarted = createService({
      runStates: runStates.store,
      conversationStore,
    })
    const result = await restarted.resumeInterruptedRuns(async (stored) => ({
      ok: true,
      request: stored as never,
    }))
    expect(result.resumed).toEqual([conversationId])
    const resumed = agentStreamCalls[0]
    if (!resumed) throw new Error('the resumed turn did not start')
    const note = JSON.stringify(resumed.uiMessages.at(-1))
    expect(note).toContain('Roo restarted')
    expect(note).toContain('details.txt')
    expect(note).toContain('attach')
    expect(note).toContain('selected')
    expect(note).toContain('again')
    await finishTurn(resumed, 'Done.')
    await waitFor(
      () => !runStates.rows.has(conversationId),
      'the resumed run to settle',
    )
  })

  it('still tells the agent about lost attachments after a second restart', async () => {
    agentStreamCalls.length = 0
    agentToReturn = createFakeAgent()
    const runStates = createRunStates()
    const conversationId = crypto.randomUUID()
    const conversationStore = createConversationStore()
    const first = createService({
      runStates: runStates.store,
      conversationStore,
    })
    const response = await first.processMessage(
      {
        ...nativeRequest(
          conversationId,
          'Fill in the form from the attached file',
        ),
        attachments: [
          {
            name: 'details.txt',
            mediaType: 'text/plain',
            data: Buffer.from('Name: Alex').toString('base64'),
          },
        ],
        selectedText: 'Selected words',
        selectedTextSource: { url: 'https://shop.test', title: 'Shop' },
      } as never,
      new AbortController().signal,
    )
    await response.body?.cancel()
    // A real hydrator drops fields it does not know, like the stored schema.
    const strip = async (stored: Record<string, unknown>) => {
      const {
        attachmentNames: _names,
        hadSelectedText: _had,
        ...request
      } = stored
      return { ok: true as const, request: request as never }
    }

    agentStreamCalls.length = 0
    agentToReturn = createFakeAgent()
    const second = createService({
      runStates: runStates.store,
      conversationStore,
    })
    expect((await second.resumeInterruptedRuns(strip)).resumed).toEqual([
      conversationId,
    ])
    const secondRun = agentStreamCalls[0]
    if (!secondRun) throw new Error('the second run did not start')

    agentStreamCalls.length = 0
    agentToReturn = createFakeAgent()
    const third = createService({
      runStates: runStates.store,
      conversationStore,
    })
    try {
      expect((await third.resumeInterruptedRuns(strip)).resumed).toEqual([
        conversationId,
      ])
      const thirdRun = agentStreamCalls[0]
      if (!thirdRun) throw new Error('the third run did not start')
      const note = JSON.stringify(thirdRun.uiMessages.at(-1))
      expect(note).toContain('Roo restarted')
      expect(note).toContain('details.txt')
      expect(note).toContain('selected')
    } finally {
      await second.stop(conversationId).catch(() => false)
      await third.stop(conversationId).catch(() => false)
    }
  })
})

describe('ChatService resume in parallel', () => {
  it('resumes another interrupted chat while one agent is slow to start', async () => {
    agentStreamCalls.length = 0
    agentToReturn = createFakeAgent()
    const slow = crypto.randomUUID()
    const fast = crypto.randomUUID()
    const runStates = createRunStates([
      interruptedRecord(slow, {
        mode: 'acp',
        userRequest: 'refactor the parser',
        request: {
          target: { type: 'claude', agentId: AGENT_ID },
          conversationId: slow,
          message: 'refactor the parser',
          isScheduledTask: false,
          mode: 'agent',
          origin: 'sidepanel',
          memoryEnabled: false,
        },
      }),
      interruptedRecord(fast, {
        userRequest: 'sort my mail',
        progress: { saved: true, tabs: [] },
      }),
    ])
    const conversationStore = createConversationStore(
      new Map([
        [
          fast,
          {
            targetType: 'browseros',
            messages: [
              {
                id: 'fast-user',
                role: 'user',
                parts: [{ type: 'text', text: 'sort my mail' }],
              },
            ],
          },
        ],
      ]),
    )
    let releaseSlow!: () => void
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve
    })
    let slowStarted!: () => void
    const slowWaiting = new Promise<void>((resolve) => {
      slowStarted = resolve
    })
    const service = createService({
      runStates: runStates.store,
      conversationStore,
      acpRuntime: {
        stream: async () => {
          slowStarted()
          await slowGate
          throw new Error('the agent start gave up')
        },
        warm: async () => {},
        close: async () => true,
        endAfterStop: () => {},
      },
    })
    const recovering = service.resumeInterruptedRuns(async (stored) => ({
      ok: true,
      request: stored as never,
    }))
    await slowWaiting
    await new Promise((resolve) => setTimeout(resolve, 500))
    try {
      expect(service.runningConversationIds()).toContain(fast)
      expect(await service.isAwaitingResume(fast)).toBe(false)
      const snapshot = await service.getRunSnapshot(fast)
      expect(snapshot?.status).toBe('running')
      expect(JSON.stringify(snapshot?.messages)).toContain('sort my mail')
    } finally {
      await service.stop(fast).catch(() => false)
      releaseSlow()
      await recovering.catch(() => undefined)
    }
  })
})

describe('ChatService resume race', () => {
  it('does not resume a run after its chat was answered meanwhile', async () => {
    const conversationId = crypto.randomUUID()
    const runStates = createRunStates([
      interruptedRecord(conversationId, {
        userRequest: 'buy the second thing',
        progress: { saved: true, tabs: [] },
      }),
    ])
    const conversationStore = createConversationStore(
      new Map([
        [
          conversationId,
          {
            targetType: 'browseros',
            messages: [
              {
                id: 'b-user',
                role: 'user',
                parts: [{ type: 'text', text: 'buy the second thing' }],
              },
            ],
          },
        ],
      ]),
    )
    let release!: () => void
    const hydrated = new Promise<void>((resolve) => {
      release = resolve
    })
    let seen!: () => void
    const waitForHydrate = new Promise<void>((resolve) => {
      seen = resolve
    })
    const hydrate = async (stored: Record<string, unknown>) => {
      seen()
      await hydrated
      return { ok: true as const, request: stored as never }
    }
    agentStreamCalls.length = 0
    agentToReturn = createFakeAgent()
    const service = createService({
      runStates: runStates.store,
      conversationStore,
    })
    const recovering = service.resumeInterruptedRuns(hydrate)
    await waitForHydrate
    const answer = await service.processMessage(
      nativeRequest(conversationId, 'never mind, do not buy it') as never,
      new AbortController().signal,
    )
    await answer.body?.cancel()
    const answered = agentStreamCalls[0]
    if (!answered) throw new Error('the answer did not start')
    await finishTurn(answered, 'Not buying it.')
    await waitFor(
      () => !runStates.rows.has(conversationId),
      'the answered run to settle',
    )
    release()
    const result = await recovering
    expect(result.resumed).toEqual([])
    // The old request is never handed to the agent again.
    expect(
      agentStreamCalls.some((call) =>
        JSON.stringify(call.uiMessages).includes('Roo restarted'),
      ),
    ).toBe(false)
    expect(
      conversationStore.saves.some((save) =>
        JSON.stringify(save.messages).includes('Roo restarted'),
      ),
    ).toBe(false)
  })

  it('does not resume a run after its chat was deleted meanwhile', async () => {
    const conversationId = crypto.randomUUID()
    const runStates = createRunStates([
      interruptedRecord(conversationId, {
        userRequest: 'buy the second thing',
        progress: { saved: true, tabs: [] },
      }),
    ])
    const conversationStore = createConversationStore(
      new Map([
        [
          conversationId,
          {
            targetType: 'browseros',
            messages: [
              {
                id: 'b-user',
                role: 'user',
                parts: [{ type: 'text', text: 'buy the second thing' }],
              },
            ],
          },
        ],
      ]),
    )
    let release!: () => void
    const hydrated = new Promise<void>((resolve) => {
      release = resolve
    })
    let seen!: () => void
    const waitForHydrate = new Promise<void>((resolve) => {
      seen = resolve
    })
    const hydrate = async (stored: Record<string, unknown>) => {
      seen()
      await hydrated
      return { ok: true as const, request: stored as never }
    }
    agentStreamCalls.length = 0
    agentToReturn = createFakeAgent()
    const service = createService({
      runStates: runStates.store,
      conversationStore,
    })
    const recovering = service.resumeInterruptedRuns(hydrate)
    await waitForHydrate
    await service.deleteSession(conversationId)
    release()
    const result = await recovering
    expect(result.resumed).toEqual([])
    expect(agentStreamCalls).toEqual([])
    expect(conversationStore.saves).toEqual([])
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
      endAfterStop: () => {},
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
        // Interrupted before its first step was saved: no conversation yet.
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
    // Nothing was saved, so the note carries the request for the panel.
    expect(sent?.metadata).toEqual({
      runResumed: true,
      request: 'refactor the parser',
    })
    expect(
      sent?.parts.some(
        (part) => part.type === 'text' && part.text.includes('Roo restarted'),
      ),
    ).toBe(true)
    await waitFor(
      () => runStates.finished.includes(conversationId),
      'the resumed ACP run to finish',
    )
    expect(runStates.begins.at(-1)).toMatchObject({
      mode: 'acp',
      resumeCount: 1,
    })
  })
})

describe('ChatService ACP resume that fails', () => {
  it('does not log what the agent said', async () => {
    const conversationId = crypto.randomUUID()
    const runStates = createRunStates([
      interruptedRecord(conversationId, {
        mode: 'acp',
        request: {
          target: { type: 'claude', agentId: AGENT_ID },
          conversationId,
          message: 'refactor the parser',
          isScheduledTask: false,
          mode: 'agent',
          origin: 'sidepanel',
          memoryEnabled: false,
        },
      }),
    ])
    const service = createService({
      runStates: runStates.store,
      acpRuntime: {
        stream: async () => {
          throw new AcpxError('bad key fake-key-0123456789', {
            code: 'RUNTIME',
          })
        },
        warm: async () => {},
        close: async () => true,
      },
    })
    const lines: string[] = []
    const warn = spyOn(logger, 'warn').mockImplementation((...entry) => {
      lines.push(JSON.stringify(entry))
    })
    try {
      await service.resumeInterruptedRuns(async (stored) => ({
        ok: true,
        request: stored as never,
      }))
    } finally {
      warn.mockRestore()
    }
    const log = lines.join('\n')
    expect(log).toContain('Failed to resume an interrupted run')
    expect(log).toContain('"code":"RUNTIME"')
    expect(log).not.toContain('fake-key')
  })
})

describe('ChatService run records and deleted conversations', () => {
  it('stops the run and removes its record when the conversation is deleted', async () => {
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
    expect(runStates.rows.has(conversationId)).toBe(true)

    await service.deleteSession(conversationId)
    expect(service.runningConversationIds()).toEqual([])
    expect(runStates.rows.has(conversationId)).toBe(false)
  })

  it('drops an interrupted run of a deleted conversation without recreating it', async () => {
    agentStreamCalls.length = 0
    agentToReturn = createFakeAgent()
    const deleted = crypto.randomUUID()
    const tooOldDeleted = crypto.randomUUID()
    const runStates = createRunStates([
      interruptedRecord(deleted, { progress: { saved: true, tabs: [] } }),
      interruptedRecord(tooOldDeleted, {
        progress: { saved: true, tabs: [] },
        startedAt: Date.now() - RUN_RECOVERY_LIMITS.MAX_AGE_MS - 1,
      }),
    ])
    const conversationStore = createConversationStore()
    const service = createService({
      runStates: runStates.store,
      conversationStore,
    })

    const result = await service.resumeInterruptedRuns(async () => {
      throw new Error('must not hydrate a deleted conversation')
    })
    expect(result).toEqual({
      resumed: [],
      abandoned: [],
      discarded: [deleted, tooOldDeleted],
    })
    // Neither a resumed run nor an abandon note brings it back.
    expect(conversationStore.saves).toEqual([])
    expect(agentStreamCalls).toEqual([])
    expect(await runStates.store.listRunning()).toEqual([])
  })
})

describe('ChatService tabs across a restart', () => {
  it('records the tabs the run owns and the step count after a saved step', async () => {
    agentStreamCalls.length = 0
    agentToReturn = createFakeAgent()
    const session = {}
    const runStates = createRunStates()
    const service = createService({
      runStates: runStates.store,
      session,
      pages: [
        { tabId: 21, windowId: 1, url: 'https://shop.test/cart', title: 'C' },
        { tabId: 22, windowId: 1, url: 'https://mail.test/', title: 'Mail' },
      ],
    })
    const conversationId = crypto.randomUUID()
    // The agent opened tab 21; tab 22 is the user's.
    tabOwnershipOf(session).claim(21, {
      id: `conversation:${conversationId}`,
      label: 'agent run',
    })
    const response = await service.processMessage(
      nativeRequest(conversationId, 'check out my cart') as never,
      new AbortController().signal,
    )
    await response.body?.cancel()
    const call = agentStreamCalls[0]
    if (!call) throw new Error('turn did not start')
    for (const chunk of STEP_ONE) call.stream.push(chunk)
    await waitFor(() => runStates.progress.length === 1, 'the progress write')
    const written = runStates.rows.get(conversationId)?.progress
    expect(written).toMatchObject({
      saved: true,
      tabs: [{ id: 21, url: 'https://shop.test/cart' }],
      // Counted so a resumed run that gets work done starts its resume
      // budget over (planRunRecovery).
      stepsSinceResume: 1,
      // The saved step holds the request, so no resume note repeats it.
      requestSaved: true,
    })
    expect(typeof written?.lastStepAt).toBe('number')

    await finishTurn(call, 'Checked out.')
    await waitFor(
      () => runStates.finished.includes(conversationId),
      'the run to settle',
    )
    // The final step is part of the turn's own save, not a checkpoint.
    expect(runStates.progress).toHaveLength(1)
  })

  it('records the tabs whose panel shows the conversation', async () => {
    agentStreamCalls.length = 0
    agentToReturn = createFakeAgent()
    const runStates = createRunStates()
    const service = createService({
      runStates: runStates.store,
      pages: [
        { tabId: 22, windowId: 1, url: 'https://mail.test/', title: 'Mail' },
      ],
    })
    const conversationId = crypto.randomUUID()
    const response = await service.processMessage(
      {
        ...nativeRequest(conversationId, 'sort my mail'),
        browserContext: {
          windowId: 1,
          activeTab: { id: 22, url: 'https://mail.test/', title: 'Mail' },
        },
      } as never,
      new AbortController().signal,
    )
    await response.body?.cancel()
    const call = agentStreamCalls[0]
    if (!call) throw new Error('turn did not start')
    for (const chunk of STEP_ONE) call.stream.push(chunk)
    await waitFor(() => runStates.progress.length === 1, 'the progress write')
    expect(runStates.rows.get(conversationId)?.progress.panelTabs).toEqual([
      { id: 22, url: 'https://mail.test/' },
    ])

    await finishTurn(call, 'Sorted.')
    await waitFor(
      () => runStates.finished.includes(conversationId),
      'the run to settle',
    )
  })

  it('routes a resumed run back to panel tabs still on their page', async () => {
    agentStreamCalls.length = 0
    agentToReturn = createFakeAgent()
    const conversationId = crypto.randomUUID()
    const runStates = createRunStates([
      interruptedRecord(conversationId, {
        progress: {
          saved: true,
          tabs: [],
          panelTabs: [
            { id: 31, url: 'https://shop.test/cart' },
            { id: 32, url: 'https://shop.test/orders' },
          ],
        },
      }),
    ])
    const service = createService({
      runStates: runStates.store,
      conversationStore: createConversationStore(
        new Map([[conversationId, { targetType: 'browseros', messages: [] }]]),
      ),
      // Tab 31 still shows the cart; tab 32 now shows something else.
      pages: [
        { tabId: 31, windowId: 1, url: 'https://shop.test/cart', title: 'C' },
        { tabId: 32, windowId: 1, url: 'https://news.test/', title: 'N' },
      ],
    })

    const result = await service.resumeInterruptedRuns(async (stored) => ({
      ok: true,
      request: stored as never,
    }))
    expect(result.resumed).toEqual([conversationId])

    const panels = service.subscribePanelAssignments().getReader()
    const routed = (await panels.read()).value?.assignments ?? []
    await panels.cancel()
    expect(routed.map((entry) => [entry.tabId, entry.conversationId])).toEqual([
      [31, conversationId],
    ])
    expect(runStates.begins.at(-1)?.progress?.panelTabs).toEqual([
      { id: 31, url: 'https://shop.test/cart' },
    ])

    const call = agentStreamCalls[0]
    if (call) await finishTurn(call, 'Done.')
    await waitFor(
      () => runStates.finished.includes(conversationId),
      'the resumed run to finish',
    )
  })

  it('routes a run interrupted before its first saved step back to its panel', async () => {
    agentStreamCalls.length = 0
    agentToReturn = createFakeAgent()
    const runStates = createRunStates()
    const pages = [
      { tabId: 22, windowId: 1, url: 'https://mail.test/', title: 'Mail' },
    ]
    const first = createService({ runStates: runStates.store, pages })
    const conversationId = crypto.randomUUID()
    const response = await first.processMessage(
      {
        ...nativeRequest(conversationId, 'sort my mail'),
        browserContext: {
          windowId: 1,
          activeTab: { id: 22, url: 'https://mail.test/', title: 'Mail' },
        },
      } as never,
      new AbortController().signal,
    )
    await response.body?.cancel()
    await waitFor(() => runStates.begins.length === 1, 'the run record')
    // The process dies here, before any step completed.
    expect(runStates.progress).toHaveLength(0)
    const interrupted = agentStreamCalls[0]

    agentStreamCalls.length = 0
    agentToReturn = createFakeAgent()
    const restarted = createService({ runStates: runStates.store, pages })
    // The resume waits for the extension; a panel asking meanwhile learns
    // the conversation is coming back, not that it is gone.
    expect(await restarted.isAwaitingResume(conversationId)).toBe(true)
    expect(await restarted.isAwaitingResume(crypto.randomUUID())).toBe(false)

    const result = await restarted.resumeInterruptedRuns(async (stored) => ({
      ok: true,
      request: stored as never,
    }))
    expect(result.resumed).toEqual([conversationId])
    expect(await restarted.isAwaitingResume(conversationId)).toBe(false)
    const panels = restarted.subscribePanelAssignments().getReader()
    const routed = (await panels.read()).value?.assignments ?? []
    await panels.cancel()
    expect(routed.map((entry) => [entry.tabId, entry.conversationId])).toEqual([
      [22, conversationId],
    ])

    const call = agentStreamCalls[0]
    if (call) await finishTurn(call, 'Sorted.')
    await waitFor(
      () => runStates.finished.includes(conversationId),
      'the resumed run to finish',
    )
    if (interrupted) await finishTurn(interrupted, 'Gone.')
  })

  it('takes back only tabs still on the same page and never grants a reused tab id', async () => {
    agentStreamCalls.length = 0
    const agent = createFakeAgent()
    agentToReturn = agent
    const session = {}
    const conversationId = crypto.randomUUID()
    const runStates = createRunStates([
      interruptedRecord(conversationId, {
        request: {
          ...nativeRequest(conversationId, 'check out my cart'),
          browserContext: {
            windowId: 1,
            activeTab: { id: 7, url: 'https://shop.test/cart', title: 'Cart' },
          },
          customMcpServerNames: ['Linear'],
        },
        progress: {
          saved: true,
          tabs: [
            { id: 11, url: 'https://shop.test/checkout?step=2' },
            { id: 12, url: 'https://shop.test/orders' },
          ],
        },
      }),
    ])
    const conversationStore = createConversationStore(
      new Map([[conversationId, { targetType: 'browseros', messages: [] }]]),
    )
    // After a browser restart tab 7 is now the user's mail, tab 11 is still
    // the checkout and tab 12 shows something else.
    const service = createService({
      runStates: runStates.store,
      conversationStore,
      session,
      pages: [
        { tabId: 7, windowId: 1, url: 'https://mail.test/inbox', title: 'M' },
        {
          tabId: 11,
          windowId: 1,
          url: 'https://shop.test/checkout?step=3',
          title: 'Checkout',
        },
        { tabId: 12, windowId: 1, url: 'https://news.test/', title: 'News' },
      ],
    })

    // Starting the run takes a moment.
    const { begin } = runStates.store
    runStates.store.begin = async (input) => {
      setSystemTime(Date.now() + 1_000)
      await begin(input)
    }
    const result = await service
      .resumeInterruptedRuns(async (stored) => ({
        ok: true,
        request: stored as never,
      }))
      .finally(() => setSystemTime())
    expect(result.resumed).toEqual([conversationId])

    const ownership = tabOwnershipOf(session)
    const taken = ownership.get(11)
    expect(taken?.ownerId).toBe(`conversation:${conversationId}`)
    // It counts as used by the resumed run, not by the one before.
    expect(taken?.lastUsedAt).toBeGreaterThan(taken?.claimedAt ?? 0)
    expect(ownership.get(12)).toBeUndefined()
    expect(ownership.get(7)).toBeUndefined()
    const begun = runStates.begins.at(-1)
    // The reused id 7 is not handed to the run as its active tab.
    const resumedContext = begun?.request.browserContext as
      | { activeTab?: unknown }
      | undefined
    expect(resumedContext).toBeDefined()
    expect(resumedContext?.activeTab).toBeUndefined()
    expect(begun?.progress).toMatchObject({
      saved: true,
      tabs: [{ id: 11, url: 'https://shop.test/checkout?step=3' }],
    })
    expect(begun?.progress.stepsSinceResume).toBeUndefined()
    // Custom MCP servers are named in the note and stay unstored.
    expect(begun?.request.customMcpServerNames).toEqual(['Linear'])
    expect(agent.appended[0]).toContain('continue in them')
    expect(agent.appended[0]).toContain('(Linear)')

    const call = agentStreamCalls[0]
    if (call) await finishTurn(call, 'Done.')
    await waitFor(
      () => runStates.finished.includes(conversationId),
      'the resumed run to finish',
    )
  })
})

describe('ChatService tabs that moved on during a restart', () => {
  const browserStart = (id: string) => ({ protocol: { browserId: () => id } })

  /** Resumes a run that left tab 7 on the sign-in page; tab 8 is the user's. */
  async function resumeOn(
    session: object,
    url: string,
    accessMode: 'auto' | 'full' = 'auto',
    progress: object = {},
  ) {
    agentStreamCalls.length = 0
    const agent = createFakeAgent()
    agentToReturn = agent
    const conversationId = crypto.randomUUID()
    const runStates = createRunStates([
      interruptedRecord(conversationId, {
        request: {
          ...nativeRequest(conversationId, 'read my mail'),
          accessMode,
          browserContext: {
            windowId: 1,
            activeTab: { id: 7, url: 'https://mail.test/login', title: 'In' },
          },
        },
        progress: {
          saved: true,
          browserId: 'start-1',
          tabs: [
            {
              id: 7,
              url: 'https://mail.test/login',
              signIn: true,
              handedOver: true,
            },
          ],
          ...progress,
        },
      }),
    ])
    const service = createService({
      runStates: runStates.store,
      conversationStore: {
        ...createConversationStore(
          new Map([
            [conversationId, { targetType: 'browseros', messages: [] }],
          ]),
        ),
        getAccessMode: async () => accessMode,
      } as never,
      session,
      pages: [
        { tabId: 7, windowId: 1, url, title: 'T' },
        {
          tabId: 8,
          windowId: 1,
          url: 'https://mail.test/login',
          title: 'Same page in another tab',
        },
      ],
    })
    await service.resumeInterruptedRuns(async (stored) => ({
      ok: true,
      request: stored as never,
    }))
    const ownership = tabOwnershipOf(session)
    const caller = { id: `conversation:${conversationId}`, label: 'run' }
    const result = {
      drives: ownership.checkDrive(7, caller).ok,
      drivesOther: ownership.checkDrive(8, caller).ok,
      activeTab: (
        runStates.begins.at(-1)?.request.browserContext as
          | { activeTab?: { id: number } }
          | undefined
      )?.activeTab?.id,
      note: agent.appended[0] ?? '',
    }
    const call = agentStreamCalls[0]
    if (call) await finishTurn(call, 'Done.')
    await waitFor(
      () => runStates.finished.includes(conversationId),
      'the resumed run to finish',
    )
    return result
  }

  it('takes its tab back on any page when only the server restarted', async () => {
    const result = await resumeOn(
      browserStart('start-1'),
      'https://elsewhere.test/inbox',
    )
    expect(result).toMatchObject({
      drives: true,
      drivesOther: false,
      activeTab: 7,
    })
    expect(result.note).toContain('Any other tab belongs to the user')
  })

  it('takes a sign-in tab back only on its site after a browser restart', async () => {
    const inbox = await resumeOn(
      browserStart('start-2'),
      'https://mail.test/inbox',
    )
    expect(inbox).toMatchObject({ drives: true, drivesOther: false })
    const elsewhere = await resumeOn(
      browserStart('start-2'),
      'https://elsewhere.test/inbox',
    )
    expect(elsewhere).toMatchObject({ drives: false, drivesOther: false })
    expect(elsewhere.activeTab).toBeUndefined()
  })

  it('goes on from the tab the user last wrote in', async () => {
    const result = await resumeOn(
      browserStart('start-1'),
      'https://mail.test/inbox',
      'auto',
      {
        messages: [{ id: 'm2', text: 'do it here instead' }],
        sentFrom: { windowId: 1, activeTab: { id: 8 } },
      },
    )
    expect(result).toMatchObject({
      drives: true,
      drivesOther: true,
      activeTab: 8,
    })
  })

  it('does not tell a run with Full access to leave other tabs alone', async () => {
    const { note } = await resumeOn(
      browserStart('start-1'),
      'https://mail.test/inbox',
      'full',
    )
    expect(note).toContain('are yours again')
    expect(note).not.toContain('Any other tab belongs to the user')
  })

  it('records a sign-in as soon as the user is asked for it', async () => {
    agentStreamCalls.length = 0
    agentToReturn = createFakeAgent()
    const session = browserStart('start-1')
    const runStates = createRunStates()
    const service = createService({ runStates: runStates.store, session })
    const conversationId = crypto.randomUUID()
    const response = await service.processMessage(
      nativeRequest(conversationId, 'read my mail') as never,
      new AbortController().signal,
    )
    await response.body?.cancel()
    await waitFor(() => agentStreamCalls.length === 1, 'the turn')
    tabOwnershipOf(session).claim(21, {
      id: `conversation:${conversationId}`,
      label: 'agent run',
    })
    const page = { pageId: 3, tabId: 21, url: 'https://mail.test/login' }
    const card = askUserBroker.register({
      conversationId,
      kind: 'takeover',
      question: 'Please sign in.',
      page,
    })
    try {
      expect(runStates.rows.get(conversationId)?.progress).toMatchObject({
        browserId: 'start-1',
        tabs: [{ id: 21, url: page.url, signIn: true }],
      })
    } finally {
      askUserBroker.withdraw(card.id)
    }
    const call = agentStreamCalls[0]
    if (call) await finishTurn(call, 'Done.')
    await waitFor(
      () => runStates.finished.includes(conversationId),
      'the run to settle',
    )
  })
})

describe('ChatService resume while the user acts', () => {
  it('skips a run that was replaced or whose chat was deleted meanwhile', async () => {
    agentStreamCalls.length = 0
    const x = crypto.randomUUID()
    const y = crypto.randomUUID()
    const saved = new Map([
      [
        x,
        {
          targetType: 'browseros' as const,
          messages: [
            {
              id: 'x-hello',
              role: 'user' as const,
              parts: [{ type: 'text' as const, text: 'HELLO' }],
            },
            {
              id: 'x-reply',
              role: 'assistant' as const,
              parts: [{ type: 'text' as const, text: 'Hi' }],
            },
          ],
        },
      ],
      [
        y,
        {
          targetType: 'browseros' as const,
          messages: [
            {
              id: 'y-hello',
              role: 'user' as const,
              parts: [{ type: 'text' as const, text: 'HELLO' }],
            },
            {
              id: 'y-reply',
              role: 'assistant' as const,
              parts: [{ type: 'text' as const, text: 'Hi' }],
            },
          ],
        },
      ],
    ])
    const conversationStore = createConversationStore(saved)
    const runStates = createRunStates([
      interruptedRecord(x, { progress: { saved: true, tabs: [] } }),
      interruptedRecord(y, { progress: { saved: true, tabs: [] } }),
    ])
    const service = createService({
      runStates: runStates.store,
      conversationStore,
    })
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let hydrateCalls = 0
    const hydrating = service.resumeInterruptedRuns(async (stored) => {
      hydrateCalls++
      await gate
      return { ok: true, request: stored as never }
    })
    await waitFor(() => hydrateCalls === 2, 'the resumes to wait')

    agentToReturn = createFakeAgent()
    const response = await service.processMessage(
      nativeRequest(x, 'forget that, just say hi') as never,
      new AbortController().signal,
    )
    await response.body?.cancel()
    const call = agentStreamCalls[0]
    if (!call) throw new Error('the new turn did not start')
    await finishTurn(call, 'Hi again')
    await waitFor(
      () => !runStates.rows.has(x),
      'the new turn to finish and clear its record',
    )

    await service.deleteSession(y)
    await conversationStore.delete(y)

    release()
    const result = await hydrating
    expect(result.resumed).toEqual([])
    expect(await conversationStore.get(y)).toBeNull()
    const savedX = await conversationStore.get(x)
    expect(
      JSON.stringify(savedX?.messages ?? []).includes(
        'restarted while you were working',
      ),
    ).toBe(false)
    expect(agentStreamCalls).toHaveLength(1)
  })

  it('skips a run replaced during a later await before it starts', async () => {
    agentStreamCalls.length = 0
    const x = crypto.randomUUID()
    const saved = new Map([
      [
        x,
        {
          targetType: 'browseros' as const,
          messages: [
            {
              id: 'x-hello',
              role: 'user' as const,
              parts: [{ type: 'text' as const, text: 'HELLO' }],
            },
            {
              id: 'x-reply',
              role: 'assistant' as const,
              parts: [{ type: 'text' as const, text: 'Hi' }],
            },
          ],
        },
      ],
    ])
    const conversationStore = createConversationStore(saved)
    const runStates = createRunStates([
      interruptedRecord(x, { progress: { saved: true, tabs: [] } }),
    ])
    const service = createService({
      runStates: runStates.store,
      conversationStore,
    })
    const browser = (
      service as unknown as {
        deps: { browser: { listPages: () => Promise<unknown[]> } }
      }
    ).deps.browser
    const originalListPages = browser.listPages
    let pagesCalls = 0
    let releasePages: () => void = () => {}
    const pagesGate = new Promise<void>((resolve) => {
      releasePages = resolve
    })
    browser.listPages = mock(async () => {
      pagesCalls++
      if (pagesCalls === 1) await pagesGate
      return originalListPages()
    })
    const hydrating = service.resumeInterruptedRuns(async (stored) => ({
      ok: true as const,
      request: stored as never,
    }))
    await waitFor(() => pagesCalls === 1, 'the first resume to list pages')

    agentToReturn = createFakeAgent()
    const response = await service.processMessage(
      nativeRequest(x, 'forget that, just say hi') as never,
      new AbortController().signal,
    )
    await response.body?.cancel()
    const call = agentStreamCalls[0]
    if (!call) throw new Error('the new turn did not start')
    await finishTurn(call, 'Hi again')
    await waitFor(
      () => !runStates.rows.has(x),
      'the new turn to finish and clear its record',
    )

    releasePages()
    const result = await hydrating
    expect(result.resumed).toEqual([])
    expect(agentStreamCalls).toHaveLength(1)
    const savedX = await conversationStore.get(x)
    expect(
      JSON.stringify(savedX?.messages ?? []).includes(
        'restarted while you were working',
      ),
    ).toBe(false)
  })
})

describe('ChatService internal notes', () => {
  it('keeps the resume note marked when its turn is retried before any output', async () => {
    agentStreamCalls.length = 0
    const agent = createFakeAgent()
    agentToReturn = agent
    const retrieve = mock(async (..._args: unknown[]) => undefined)
    const conversationId = crypto.randomUUID()
    const runStates = createRunStates([
      interruptedRecord(conversationId, {
        request: {
          ...nativeRequest(conversationId, 'check out my cart'),
          memoryEnabled: true,
        },
      }),
    ])
    const service = createService({
      runStates: runStates.store,
      memory: { retrieve, learn: async () => {} },
    })
    await service.resumeInterruptedRuns(async (stored) => ({
      ok: true,
      request: stored as never,
    }))
    const first = agentStreamCalls[0]
    if (!first) throw new Error('resumed turn did not start')
    first.stream.push({ type: 'error', errorText: RATE_LIMITED })
    first.stream.close()

    await waitLong(() => agentStreamCalls.length === 2, 'the retry')
    // The note was taken off and added again, still marked as the resume.
    const notes = userMessages(agent.messages)
    expect(notes).toHaveLength(1)
    expect(notes[0]?.metadata).toEqual({
      runResumed: true,
      request: 'check out my cart',
    })
    // Memory is read with what the user asked, not with the note.
    expect(retrieve.mock.calls.map((args) => args[0])).toEqual([
      'check out my cart',
      'check out my cart',
    ])

    const retry = agentStreamCalls[1]
    if (retry) await finishTurn(retry, 'Checked out.')
    await waitFor(
      () => runStates.finished.includes(conversationId),
      'the resumed run to finish',
    )
  })

  it('marks the note that continues a cut-off reply and keeps it out of memory', async () => {
    agentStreamCalls.length = 0
    const agent = createFakeAgent()
    agentToReturn = agent
    const retrieve = mock(async (..._args: unknown[]) => undefined)
    const service = createService({
      memory: { retrieve, learn: async () => {} },
    })
    const conversationId = crypto.randomUUID()
    const response = await service.processMessage(
      {
        ...nativeRequest(conversationId, 'compare prices'),
        memoryEnabled: true,
      } as never,
      new AbortController().signal,
    )
    await response.body?.cancel()
    const first = agentStreamCalls[0]
    if (!first) throw new Error('turn did not start')
    for (const chunk of STEP_ONE) first.stream.push(chunk)
    first.stream.push({ type: 'error', errorText: RATE_LIMITED })
    first.stream.close()

    await waitLong(() => agentStreamCalls.length === 2, 'the retry')
    const continued = userMessages(agent.messages).at(-1)
    expect(continued?.metadata).toEqual({
      turnContinued: true,
      takesOver: userMessages(agent.messages)[0]?.id,
    })
    expect(agent.appended.at(-1)).toContain('cut off')
    expect(retrieve.mock.calls.map((args) => args[0])).toEqual([
      'compare prices',
      'compare prices',
    ])

    const retry = agentStreamCalls[1]
    if (retry) await finishTurn(retry, 'Cheapest is B.')
    await waitFor(
      () => service.runningConversationIds().length === 0,
      'the run to finish',
    )
  })
})
