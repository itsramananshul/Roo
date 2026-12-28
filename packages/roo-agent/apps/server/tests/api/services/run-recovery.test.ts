/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { UIMessage, UIMessageChunk } from 'ai'
import { eq } from 'drizzle-orm'
import { storedRunHydrator } from '../../../src/api/routes/chat'
import { hydrateChatProvider } from '../../../src/api/services/chat-provider-config'
import {
  browserContextForResume,
  buildAssistantMessage,
  checkpointSteps,
  isSamePage,
  matchSavedTab,
  planRunRecovery,
  RUN_RECOVERY_LIMITS,
  requestInHistory,
  resumeAfterRestartMessage,
  resumesInARow,
  sanitizeRunRequest,
  storedCustomMcpServerNames,
} from '../../../src/api/services/run-recovery'
import { ChatRequestSchema, type RooChatRequest } from '../../../src/api/types'
import {
  DbRunStateStore,
  type RunStateRecord,
} from '../../../src/lib/conversations/run-state-store'
import { closeDb, getDb, initializeDb } from '../../../src/lib/db'
import {
  conversationRunStates,
  type ProviderRow,
} from '../../../src/lib/db/schema'

const NOW = 1_800_000_000_000

function record(overrides: Partial<RunStateRecord> = {}): RunStateRecord {
  return {
    conversationId: crypto.randomUUID(),
    runId: crypto.randomUUID(),
    mode: 'native',
    status: 'running',
    userRequest: 'do it',
    request: { conversationId: 'x' },
    progress: { saved: false, tabs: [] },
    resumeCount: 0,
    startedAt: NOW - 1000,
    updatedAt: NOW - 500,
    ...overrides,
  }
}

describe('planRunRecovery', () => {
  it('resumes recent runs and abandons old, over-resumed or unreadable ones', () => {
    const fresh = record()
    const secondResume = record({ resumeCount: 1 })
    const old = record({ startedAt: NOW - RUN_RECOVERY_LIMITS.MAX_AGE_MS - 1 })
    const limit = record({ resumeCount: RUN_RECOVERY_LIMITS.MAX_AUTO_RESUMES })
    const unreadable = record({ request: {} })
    const settled = record({ status: 'aborted' })

    const plan = planRunRecovery(
      [fresh, secondResume, old, limit, unreadable, settled],
      NOW,
    )

    expect(plan.resume).toEqual([fresh, secondResume])
    expect(plan.abandon).toEqual([
      { record: old, reason: 'too_old' },
      { record: limit, reason: 'resume_limit' },
      { record: unreadable, reason: 'invalid_request' },
    ])
  })

  it('allows at most two automatic resumes', () => {
    expect(RUN_RECOVERY_LIMITS.MAX_AUTO_RESUMES).toBe(2)
  })
})

describe('sanitizeRunRequest', () => {
  it('drops credentials, attachments, history and page contents', () => {
    const stored = sanitizeRunRequest({
      target: { type: 'browseros', providerId: 'p1' },
      provider: 'bedrock',
      model: 'm',
      apiKey: 'sk-1',
      accessKeyId: 'AKIA',
      secretAccessKey: 'secret',
      sessionToken: 'token',
      headers: { Authorization: 'Bearer x' },
      conversationId: 'c',
      message: 'hello',
      attachments: [{ mediaType: 'image/png', data: 'AAAA' }],
      previousConversation: [{ role: 'user', content: 'old' }],
      selectedText: 'card number',
      browserContext: {
        windowId: 3,
        activeTab: {
          id: 7,
          url: 'https://a.test',
          title: 'A',
          page: {
            url: 'https://a.test',
            title: 'A',
            headings: [],
            text: 'private page text',
          },
        },
        tabs: [{ id: 8 }],
        enabledMcpServers: ['slack'],
        customMcpServers: [
          { name: 'Linear', url: 'https://mcp.test/sse?token=mcp-secret' },
        ],
      },
    } as never)

    const json = JSON.stringify(stored)
    for (const secret of [
      'sk-1',
      'AKIA',
      'secret',
      'token',
      'Bearer',
      'AAAA',
      'old',
      'card number',
      'private page text',
      'mcp-secret',
      'mcp.test',
    ]) {
      expect(json).not.toContain(secret)
    }
    expect(stored).toMatchObject({
      provider: 'bedrock',
      message: 'hello',
      target: { type: 'browseros', providerId: 'p1' },
      browserContext: {
        windowId: 3,
        activeTab: { id: 7, url: 'https://a.test' },
        enabledMcpServers: ['slack'],
      },
    })
    // Custom servers are kept by name only, for the resume note.
    expect(storedCustomMcpServerNames(stored)).toEqual(['Linear'])
    expect(
      (stored.browserContext as { customMcpServers?: unknown })
        .customMcpServers,
    ).toBeUndefined()
  })
})

describe('resumeAfterRestartMessage', () => {
  it('lets the agent say that its last reply had finished the task', () => {
    expect(resumeAfterRestartMessage('ship it')).toContain(
      'If your last reply already finished it, just say so.',
    )
  })

  it('says to continue in its own tabs and names custom servers it lost', () => {
    const note = resumeAfterRestartMessage('ship it', {
      droppedCustomMcpServers: ['Linear', 'Jira'],
    })
    expect(note).toContain('list the tabs')
    expect(note).toContain('continue in them')
    expect(note).toContain('(Linear, Jira) are not available')
    expect(resumeAfterRestartMessage('ship it')).not.toContain('MCP')
  })

  it('does not close the other tabs to a run with Full access', () => {
    const warning = 'Any other tab belongs to the user'
    expect(resumeAfterRestartMessage('ship it')).toContain(warning)
    const note = resumeAfterRestartMessage('ship it', { fullAccess: true })
    expect(note).toContain('continue in them')
    expect(note).not.toContain(warning)
  })

  it('never cuts an emoji in half when it shortens the request', () => {
    // In one of them every emoji starts at an odd place.
    for (const start of ['', 'x']) {
      const note = resumeAfterRestartMessage(start + '😀'.repeat(400))
      expect(note).toContain('😀')
      expect(note).toContain('…')
      expect(note).not.toMatch(/\p{Surrogate}/u)
    }
  })
})

describe('isSamePage', () => {
  it('compares origin and path only', () => {
    expect(isSamePage('https://a.test/cart?x=1#y', 'https://a.test/cart')).toBe(
      true,
    )
    expect(isSamePage('https://a.test/cart', 'https://a.test/orders')).toBe(
      false,
    )
    expect(isSamePage('https://a.test/cart', 'http://a.test/cart')).toBe(false)
    expect(isSamePage('https://a.test/', undefined)).toBe(false)
    expect(isSamePage('not a url', 'not a url')).toBe(false)
  })
})

describe('matchSavedTab', () => {
  const saved = { id: 7, url: 'https://shop.test/login' }
  const at = (url: string, tabId = 7) => [{ tabId, url, title: 'T' }]

  it('needs only the id while the browser kept running', () => {
    expect(matchSavedTab(saved, at('https://other.test/'), true)).toBeDefined()
    // Never another tab, though it shows the very page.
    expect(matchSavedTab(saved, at(saved.url, 8), true)).toBeUndefined()
  })

  it('knows a sign-in tab by its site after the browser restarted', () => {
    const signIn = { ...saved, signIn: true as const }
    for (const url of [
      'https://shop.test/account',
      'https://www.shop.test/',
      'https://my.shop.test/home',
    ]) {
      expect(matchSavedTab(signIn, at(url))).toBeDefined()
      expect(matchSavedTab(saved, at(url))).toBeUndefined()
    }
    for (const url of [
      'https://other.test/login',
      'https://shop.test.evil.test/',
      'http://shop.test/account',
      'about:blank',
    ]) {
      expect(matchSavedTab(signIn, at(url))).toBeUndefined()
    }
    expect(
      matchSavedTab(signIn, at('https://shop.test/account', 8)),
    ).toBeUndefined()
  })
})

describe('browserContextForResume', () => {
  const context = {
    windowId: 1,
    activeTab: { id: 7, pageId: 3, url: 'https://old.test', title: 'Old' },
    selectedTabs: [{ id: 9 }],
    customMcpServers: [{ name: 'x', url: 'https://mcp.test' }],
  }

  it('keeps a tab still on the same page with its current URL, without its page id', () => {
    expect(
      browserContextForResume(context, [
        {
          tabId: 7,
          windowId: 1,
          url: 'https://old.test/?reloaded=1',
          title: 'New',
        },
      ]),
    ).toEqual({
      windowId: 1,
      activeTab: { id: 7, url: 'https://old.test/?reloaded=1', title: 'New' },
    })
  })

  it('never hands over a tab whose id now shows another page', () => {
    // After a browser restart id 7 can be any tab, such as the user's mail.
    expect(
      browserContextForResume(context, [
        { tabId: 7, windowId: 1, url: 'https://mail.test/inbox', title: 'M' },
      ]),
    ).toEqual({ windowId: 1 })
    expect(
      browserContextForResume({ activeTab: { id: 7 } }, [
        { tabId: 7, url: 'https://old.test', title: 'Old' },
      ]),
    ).toEqual({})
  })

  it('drops tabs and windows that are gone after a browser restart', () => {
    expect(
      browserContextForResume(context, [
        { tabId: 100, windowId: 50, url: 'https://x.test', title: 'X' },
      ]),
    ).toEqual({})
    expect(browserContextForResume(context, undefined)).toEqual({})
  })
})

describe('checkpointSteps', () => {
  it('hands over the reply built so far after each completed step', async () => {
    const saved: UIMessage[] = []
    let release!: () => void
    const firstSave = new Promise<void>((resolve) => {
      release = resolve
    })
    const parts: UIMessageChunk[] = [
      { type: 'start', messageId: 'm1' },
      { type: 'start-step' },
      { type: 'text-start', id: 't' },
      { type: 'text-delta', id: 't', delta: 'one' },
      { type: 'text-end', id: 't' },
      { type: 'finish-step' },
      { type: 'start-step' },
      { type: 'text-start', id: 'u' },
      { type: 'text-delta', id: 'u', delta: 'two' },
      { type: 'text-end', id: 'u' },
      { type: 'finish-step' },
      { type: 'start-step' },
      { type: 'text-start', id: 'v' },
      { type: 'text-delta', id: 'v', delta: 'three' },
      { type: 'text-end', id: 'v' },
      { type: 'finish-step' },
      { type: 'finish' },
    ]
    const source = new ReadableStream<UIMessageChunk>({
      start(controller) {
        for (const part of parts) controller.enqueue(part)
        controller.close()
      },
    })
    const out: UIMessageChunk[] = []
    const piped = checkpointSteps(source, async (message) => {
      saved.push(structuredClone(message))
      if (saved.length === 1) await firstSave
    })
    for await (const chunk of piped) out.push(chunk)
    // The stream itself is untouched.
    expect(out).toEqual(parts)
    release()
    await new Promise((resolve) => setTimeout(resolve, 20))

    // The first checkpoint saw one step; steps that finished while it was
    // saving were folded into a single later checkpoint with everything.
    expect(saved).toHaveLength(2)
    expect(saved[0]?.id).toBe('m1')
    expect(texts(saved[0])).toEqual(['one'])
    expect(texts(saved[1])).toEqual(['one', 'two', 'three'])
  })

  it('saves the same reply as a client builds, whatever it is made of', async () => {
    const turn: UIMessageChunk[] = [
      { type: 'start', messageId: 'm3', messageMetadata: { a: 1 } },
      { type: 'start-step' },
      { type: 'reasoning-start', id: 'r' },
      { type: 'reasoning-delta', id: 'r', delta: 'hm' },
      { type: 'text-start', id: 't' },
      { type: 'text-delta', id: 't', delta: 'par' },
      ...toolCall('c1', { content: [{ type: 'text', text: 'page' }] }),
      { type: 'text-delta', id: 't', delta: 'tial' },
      { type: 'text-end', id: 't' },
      { type: 'reasoning-end', id: 'r' },
      { type: 'finish-step' },
      { type: 'start' },
      { type: 'start-step' },
      { type: 'data-note', id: 'n', data: 'first' },
      { type: 'tool-input-start', toolCallId: 'c2', toolName: 'act' },
      { type: 'tool-input-delta', toolCallId: 'c2', inputTextDelta: '{"a":' },
      { type: 'tool-input-delta', toolCallId: 'c2', inputTextDelta: '2' },
      ...toolCall('c3', 'other'),
      { type: 'data-note', id: 'n', data: 'second' },
      {
        type: 'tool-input-available',
        toolCallId: 'c2',
        toolName: 'act',
        input: { a: 2 },
      },
      { type: 'tool-output-error', toolCallId: 'c2', errorText: 'no' },
      { type: 'error', errorText: 'boom' },
      { type: 'finish-step' },
      { type: 'finish', messageMetadata: { b: 2 } },
    ]
    const before = structuredClone(turn)
    const saved = await savedAfterEachPiece(turn)

    expect(turn).toEqual(before)
    expect(saved.length).toBe(5)
    for (const { count, message } of saved) {
      expect(message).toEqual(
        (await buildAssistantMessage(
          structuredClone(before.slice(0, count)),
        )) as UIMessage,
      )
    }
  })

  it('saves once when a step ends right after a tool result', async () => {
    const saved = await savedAfterEachPiece([
      { type: 'start', messageId: 'm6' },
      { type: 'start-step' },
      { type: 'text-start', id: 't' },
      { type: 'text-delta', id: 't', delta: 'checking' },
      { type: 'text-end', id: 't' },
      ...toolCall('c1', 'result'),
      { type: 'finish-step' },
    ])

    expect(saved).toHaveLength(1)
    expect(texts(saved[0]?.message)).toEqual(['checking'])
  })

  it('saves at finish-step when more came after a tool result', async () => {
    const saved = await savedAfterEachPiece([
      { type: 'start', messageId: 'm7' },
      { type: 'start-step' },
      ...toolCall('c1', 'result'),
      { type: 'text-start', id: 't' },
      { type: 'text-delta', id: 't', delta: 'more' },
      { type: 'text-end', id: 't' },
      { type: 'finish-step' },
    ])

    expect(saved).toHaveLength(2)
    expect(texts(saved[1]?.message)).toEqual(['more'])
  })

  it('keeps saving what came before a piece that does not fit', async () => {
    const saved = await savedAfterEachPiece([
      { type: 'start', messageId: 'm4' },
      ...toolCall('c1', 'one'),
      { type: 'text-start', id: 't' },
      { type: 'text-delta', id: 't', delta: 'kept' },
      { type: 'text-delta', id: 'missing', delta: 'x' },
      ...toolCall('c2', 'two'),
      { type: 'finish-step' },
    ])

    expect(saved.length).toBe(2)
    expect(texts(saved[1]?.message)).toEqual(['kept'])
  })

  it('does not copy the reply for every piece of a long run', async () => {
    const steps = 20
    const turn: UIMessageChunk[] = [{ type: 'start', messageId: 'm5' }]
    for (let step = 0; step < steps; step++) {
      turn.push({ type: 'start-step' }, { type: 'text-start', id: `t${step}` })
      for (let piece = 0; piece < 30; piece++) {
        turn.push({ type: 'text-delta', id: `t${step}`, delta: 'word ' })
      }
      turn.push({ type: 'text-end', id: `t${step}` })
      turn.push(...toolCall(`c${step}`, 'result'), { type: 'finish-step' })
    }
    const copy = spyOn(globalThis, 'structuredClone')
    try {
      const saved = await savedAfterEachPiece(turn)
      expect(saved.length).toBe(steps)
      // A few per save, not one per piece so far (over 12,000 here).
      expect(copy.mock.calls.length).toBeLessThanOrEqual(saved.length * 3)
    } finally {
      copy.mockRestore()
    }
  }, 15_000)

  it('keeps the progress before an error chunk', async () => {
    const message = await buildAssistantMessage([
      { type: 'start', messageId: 'm2' },
      { type: 'text-start', id: 't' },
      { type: 'text-delta', id: 't', delta: 'partial' },
      { type: 'text-end', id: 't' },
      { type: 'error', errorText: 'boom' },
    ])
    expect(texts(message)).toEqual(['partial'])
    expect(await buildAssistantMessage([])).toBeUndefined()
  })
})

function toolCall(toolCallId: string, output: unknown): UIMessageChunk[] {
  const call = { toolCallId, toolName: 'read', dynamic: true }
  return [
    { type: 'tool-input-start', ...call },
    { type: 'tool-input-available', ...call, input: { page: 1 } },
    { type: 'tool-output-available', toolCallId, dynamic: true, output },
  ]
}

/** Sends a turn slowly enough that every checkpoint is saved by itself. */
async function savedAfterEachPiece(turn: UIMessageChunk[]) {
  const saved: { count: number; message: UIMessage }[] = []
  let count = 0
  const input = new TransformStream<UIMessageChunk, UIMessageChunk>()
  const writer = input.writable.getWriter()
  const reader = checkpointSteps(input.readable, async (message) => {
    saved.push({ count, message })
  }).getReader()
  for (const chunk of turn) {
    count++
    void writer.write(chunk)
    await reader.read()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  await new Promise((resolve) => setTimeout(resolve, 20))
  return saved
}

function texts(message: UIMessage | undefined): string[] {
  return (message?.parts ?? []).flatMap((part) =>
    part.type === 'text' ? [part.text] : [],
  )
}

describe('storedRunHydrator', () => {
  const row = {
    id: 'p1',
    kind: 'llm',
    type: 'openai',
    modelId: 'gpt-5',
    apiKey: 'sk-stored',
    supportsImages: true,
    contextWindow: 1000,
  } as unknown as ProviderRow
  const lookup = (found: ProviderRow | null) => ({
    get: async () => found,
    getDefault: async () => found,
  })
  const stored = {
    target: { type: 'browseros', providerId: 'p1' },
    provider: 'openai',
    model: 'gpt-5',
    conversationId: crypto.randomUUID(),
    message: 'hi',
  }

  it('reads a native run’s credentials from its stored provider again', async () => {
    const result = await storedRunHydrator(lookup(row))(stored)
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.request).toMatchObject({ apiKey: 'sk-stored' })
  })

  it('reads back a run recorded on a provider without reasoning settings', async () => {
    // A stored row has null for settings it was never given; the recorded
    // request carried those nulls and failed the request schema on resume.
    const bare = {
      ...row,
      reasoningEffort: null,
      reasoningSummary: null,
    } as unknown as ProviderRow
    const sent = ChatRequestSchema.parse({
      conversationId: crypto.randomUUID(),
      message: 'hi',
      target: { type: 'browseros', providerId: 'p1' },
    }) as RooChatRequest
    const hydrated = await hydrateChatProvider(sent, lookup(bare))
    if (!hydrated.ok) throw new Error(hydrated.error)
    const recorded = JSON.parse(
      JSON.stringify(sanitizeRunRequest(hydrated.request)),
    )

    const result = await storedRunHydrator(lookup(bare))(recorded)
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.request).toMatchObject({ apiKey: 'sk-stored' })
  })

  it('reads back a run whose saved provider uses minimal reasoning effort', async () => {
    const minimal = {
      ...row,
      reasoningEffort: 'minimal',
      reasoningSummary: null,
    } as unknown as ProviderRow
    const sent = ChatRequestSchema.parse({
      conversationId: crypto.randomUUID(),
      message: 'hi',
      target: { type: 'browseros', providerId: 'p1' },
    }) as RooChatRequest
    const hydrated = await hydrateChatProvider(sent, lookup(minimal))
    if (!hydrated.ok) throw new Error(hydrated.error)
    const recorded = JSON.parse(
      JSON.stringify(sanitizeRunRequest(hydrated.request)),
    )
    expect(recorded.reasoningEffort).toBe('minimal')

    const result = await storedRunHydrator(lookup(minimal))(recorded)
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.request).toMatchObject({ apiKey: 'sk-stored' })
  })

  it('refuses a provider whose key only ever arrived inline', async () => {
    expect(await storedRunHydrator(lookup(null))(stored)).toEqual({
      ok: false,
      reason: 'credentials_unavailable',
    })
  })

  it('passes an ACP request through and rejects an unreadable one', async () => {
    const acp = {
      target: {
        type: 'claude',
        agentId: '4a815af8-7555-4d65-b789-3be98f567a2d',
      },
      conversationId: crypto.randomUUID(),
      message: 'go',
    }
    const result = await storedRunHydrator(lookup(null))(acp)
    expect(result.ok && result.request.target.type).toBe('claude')
    expect(await storedRunHydrator(lookup(row))({ nonsense: true })).toEqual({
      ok: false,
      reason: 'invalid_request',
    })
  })
})

describe('DbRunStateStore', () => {
  let dir: string | undefined
  afterEach(() => {
    closeDb()
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = undefined
  })

  it('keeps one row per running conversation and removes it when the run finishes', async () => {
    dir = mkdtempSync(join(tmpdir(), 'roo-run-states-'))
    initializeDb({ dbPath: join(dir, 'roo.sqlite') })
    const store = new DbRunStateStore()
    const base = {
      conversationId: 'c1',
      mode: 'native' as const,
      userRequest: 'first',
      request: { message: 'first' },
      resumeCount: 0,
      startedAt: 10,
    }
    await store.begin({ ...base, runId: 'r1' })
    expect((await store.listRunning()).map((row) => row.runId)).toEqual(['r1'])

    await store.begin({ ...base, runId: 'r2', resumeCount: 1 })
    // A late finish from the replaced run does not touch the new one.
    await store.finish('c1', 'r1')
    const running = await store.listRunning()
    expect(running).toHaveLength(1)
    expect(running[0]).toMatchObject({
      runId: 'r2',
      resumeCount: 1,
      startedAt: 10,
      request: { message: 'first' },
      progress: { saved: false, tabs: [] },
    })

    // Progress lands only on the latest run, beside the request.
    const progress = {
      saved: true,
      tabs: [{ id: 4, url: 'https://shop.test/cart' }],
      // The tabs whose panel showed the conversation survive a restart too.
      panelTabs: [{ id: 9, url: 'https://shop.test/' }],
    }
    await store.updateProgress('c1', 'r1', { saved: true, tabs: [] })
    await store.updateProgress('c1', 'r2', progress)
    expect(await store.get('c1')).toMatchObject({
      request: { message: 'first' },
      progress,
    })
    expect((await store.get('c1'))?.request).not.toHaveProperty('runProgress')

    // A settled run keeps nothing.
    await store.finish('c1', 'r2')
    expect(await store.get('c1')).toBeUndefined()
    expect(await store.listRunning()).toEqual([])

    await store.begin({ ...base, runId: 'r3', progress })
    expect((await store.get('c1'))?.progress).toEqual(progress)
    await store.delete('c1')
    expect(await store.get('c1')).toBeUndefined()
  })

  it('reads back every progress field it wrote', async () => {
    dir = mkdtempSync(join(tmpdir(), 'roo-run-states-'))
    initializeDb({ dbPath: join(dir, 'roo.sqlite') })
    const store = new DbRunStateStore()
    // The step count and time keep a long task resuming across restarts,
    // and requestSaved keeps a resume note from losing or repeating the
    // user's request; all of them were dropped on read before.
    const progress = {
      saved: true,
      tabs: [
        { id: 4, url: 'https://shop.test/cart' },
        {
          id: 5,
          url: 'https://mail.test/login',
          signIn: true as const,
          handedOver: true as const,
        },
      ],
      browserId: 'browser-1',
      stepsSinceResume: 3,
      lastStepAt: 1_700_000_000_000,
      requestSaved: false,
      messages: [{ id: 'm2', text: 'here' }],
      sentFrom: {
        windowId: 1,
        activeTab: { id: 5, url: 'https://mail.test/login' },
      },
    }
    await store.begin({
      conversationId: 'c1',
      runId: 'r1',
      mode: 'native',
      userRequest: 'pay the invoice',
      request: { message: 'pay the invoice' },
      progress,
      resumeCount: 1,
      startedAt: 10,
    })
    expect((await store.get('c1'))?.progress).toEqual(progress)
    const [running] = await store.listRunning()
    expect(running?.progress).toEqual(progress)
    expect(running ? resumesInARow(running) : undefined).toBe(1)
  })

  it('reads and cleans up rows left by earlier versions', async () => {
    dir = mkdtempSync(join(tmpdir(), 'roo-run-states-'))
    initializeDb({ dbPath: join(dir, 'roo.sqlite') })
    const store = new DbRunStateStore()
    const base = {
      mode: 'native' as const,
      userRequest: 'x',
      request: { message: 'x' },
      resumeCount: 0,
      startedAt: 10,
    }
    await store.begin({ ...base, conversationId: 'old', runId: 'r1' })
    await store.begin({ ...base, conversationId: 'live', runId: 'r2' })
    getDb()
      .update(conversationRunStates)
      .set({ status: 'completed' })
      .where(eq(conversationRunStates.conversationId, 'old'))
      .run()

    // A row from before progress was recorded counts as saved, so a
    // deleted conversation is not recreated by its resume.
    getDb()
      .update(conversationRunStates)
      .set({ requestJson: JSON.stringify({ message: 'x' }) })
      .where(eq(conversationRunStates.conversationId, 'live'))
      .run()
    expect((await store.get('live'))?.progress).toEqual({
      saved: true,
      tabs: [],
    })

    await store.deleteSettled()
    expect(await store.get('old')).toBeUndefined()
    expect(
      (await store.listRunning()).map((row) => row.conversationId),
    ).toEqual(['live'])
  })
})

describe('requestInHistory', () => {
  it('follows requestSaved, not whether the conversation existed', () => {
    expect(
      requestInHistory({ saved: true, requestSaved: false, tabs: [] }),
    ).toBe(false)
    expect(
      requestInHistory({ saved: true, requestSaved: true, tabs: [] }),
    ).toBe(true)
    // Rows from before requestSaved was recorded fall back to saved.
    expect(requestInHistory({ saved: false, tabs: [] })).toBe(false)
    expect(requestInHistory({ saved: true, tabs: [] })).toBe(true)
  })
})

describe('planRunRecovery across many restarts', () => {
  it('keeps resuming a run that got work done since its last resume', () => {
    const busy = record({
      resumeCount: RUN_RECOVERY_LIMITS.MAX_AUTO_RESUMES + 5,
      progress: { saved: true, tabs: [], stepsSinceResume: 3 },
    })
    expect(planRunRecovery([busy], NOW).resume).toHaveLength(1)
    expect(resumesInARow(busy)).toBe(1)
  })

  it('abandons a run that keeps dying before saving a step', () => {
    const looping = record({
      resumeCount: RUN_RECOVERY_LIMITS.MAX_AUTO_RESUMES,
      progress: { saved: true, tabs: [], stepsSinceResume: 0 },
    })
    expect(planRunRecovery([looping], NOW).abandon[0]?.reason).toBe(
      'resume_limit',
    )
  })

  it('judges age by the last saved step, not the start', () => {
    const longTask = record({
      startedAt: NOW - 3 * RUN_RECOVERY_LIMITS.MAX_AGE_MS,
      progress: { saved: true, tabs: [], lastStepAt: NOW - 60_000 },
    })
    expect(planRunRecovery([longTask], NOW).resume).toHaveLength(1)
  })
})
