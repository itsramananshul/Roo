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
import { storedRunHydrator } from '../../../src/api/routes/chat'
import {
  browserContextForResume,
  buildAssistantMessage,
  checkpointSteps,
  planRunRecovery,
  RUN_RECOVERY_LIMITS,
  sanitizeRunRequest,
} from '../../../src/api/services/run-recovery'
import {
  DbRunStateStore,
  type RunStateRecord,
} from '../../../src/lib/conversations/run-state-store'
import { closeDb, initializeDb } from '../../../src/lib/db'
import type { ProviderRow } from '../../../src/lib/db/schema'

const NOW = 1_800_000_000_000

function record(overrides: Partial<RunStateRecord> = {}): RunStateRecord {
  return {
    conversationId: crypto.randomUUID(),
    runId: crypto.randomUUID(),
    mode: 'native',
    status: 'running',
    userRequest: 'do it',
    request: { conversationId: 'x' },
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
  })
})

describe('browserContextForResume', () => {
  const context = {
    windowId: 1,
    activeTab: { id: 7, pageId: 3, url: 'https://old.test', title: 'Old' },
    selectedTabs: [{ id: 9 }],
    customMcpServers: [{ name: 'x', url: 'https://mcp.test' }],
  }

  it('keeps a tab that still exists with its current page, without its page id', () => {
    expect(
      browserContextForResume(context, [
        { tabId: 7, windowId: 1, url: 'https://new.test', title: 'New' },
      ]),
    ).toEqual({
      windowId: 1,
      activeTab: { id: 7, url: 'https://new.test', title: 'New' },
      customMcpServers: [{ name: 'x', url: 'https://mcp.test' }],
    })
  })

  it('drops tabs and windows that are gone after a browser restart', () => {
    expect(
      browserContextForResume(context, [
        { tabId: 100, windowId: 50, url: 'https://x.test', title: 'X' },
      ]),
    ).toEqual({ customMcpServers: [{ name: 'x', url: 'https://mcp.test' }] })
    expect(browserContextForResume(context, undefined)).toEqual({
      customMcpServers: [{ name: 'x', url: 'https://mcp.test' }],
    })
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

  it('keeps one row per conversation and settles only the latest run', async () => {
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
    // A late settle from the replaced run does not touch the new one.
    await store.settle('c1', 'r1', 'completed')
    const running = await store.listRunning()
    expect(running).toHaveLength(1)
    expect(running[0]).toMatchObject({
      runId: 'r2',
      resumeCount: 1,
      startedAt: 10,
      request: { message: 'first' },
    })

    await store.abandon('c1', 'r2', 'resume_limit')
    expect(await store.listRunning()).toEqual([])
    expect(await store.get('c1')).toMatchObject({
      status: 'abandoned',
      abandonedReason: 'resume_limit',
    })
    await store.delete('c1')
    expect(await store.get('c1')).toBeUndefined()
  })
})
