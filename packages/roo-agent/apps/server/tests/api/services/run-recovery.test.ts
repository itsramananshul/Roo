/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, describe, expect, it } from 'bun:test'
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
      tabs: [{ id: 4, url: 'https://shop.test/cart' }],
      stepsSinceResume: 3,
      lastStepAt: 1_700_000_000_000,
      requestSaved: false,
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
