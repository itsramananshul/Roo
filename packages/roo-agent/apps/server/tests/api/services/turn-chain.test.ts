/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import type { UIMessageChunk } from 'ai'
import {
  chainTurnStreams,
  followUpRequest,
  refreshBrowserContext,
} from '../../../src/api/services/turn-chain'

function turn(text: string): ReadableStream<UIMessageChunk> {
  const id = crypto.randomUUID()
  return new ReadableStream<UIMessageChunk>({
    start(controller) {
      controller.enqueue({ type: 'start', messageId: id })
      controller.enqueue({ type: 'text-start', id })
      controller.enqueue({ type: 'text-delta', id, delta: text })
      controller.enqueue({ type: 'text-end', id })
      controller.enqueue({ type: 'finish', finishReason: 'stop' })
      controller.close()
    },
  })
}

async function collect(stream: ReadableStream<UIMessageChunk>) {
  const chunks: UIMessageChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

describe('chainTurnStreams', () => {
  it('streams several turns as one message: first start, last finish', async () => {
    let turns = 1
    const chunks = await collect(
      chainTurnStreams(
        turn('one'),
        () => (turns++ < 3 ? turn(`turn ${turns}`) : undefined),
        String,
      ),
    )
    expect(chunks.filter((c) => c.type === 'start')).toHaveLength(1)
    expect(chunks[0]?.type).toBe('start')
    expect(chunks.filter((c) => c.type === 'finish')).toHaveLength(1)
    expect(chunks.at(-1)?.type).toBe('finish')
    expect(chunks.filter((c) => c.type === 'text-delta')).toHaveLength(3)
  })

  it('reports what each turn did', async () => {
    const outcomes: unknown[] = []
    await collect(
      chainTurnStreams(
        new ReadableStream<UIMessageChunk>({
          start(controller) {
            controller.enqueue({ type: 'error', errorText: 'rate limited' })
            controller.close()
          },
        }),
        (outcome) => {
          outcomes.push(outcome)
          return undefined
        },
        String,
      ),
    )
    expect(outcomes).toEqual([{ produced: false, errored: true }])
  })

  it('turns a failure to start the next turn into an error chunk', async () => {
    const chunks = await collect(
      chainTurnStreams(
        turn('one'),
        async () => {
          throw new Error('agent busy')
        },
        (error) => (error as Error).message,
      ),
    )
    expect(chunks.at(-2)).toEqual({ type: 'error', errorText: 'agent busy' })
    expect(chunks.at(-1)?.type).toBe('finish')
  })

  it('cancels the turn in flight, and waits for it, when the run is cancelled', async () => {
    const events: string[] = []
    const inner = new ReadableStream<UIMessageChunk>({
      start(controller) {
        controller.enqueue({ type: 'start', messageId: 'm' })
      },
      async cancel() {
        await new Promise((resolve) => setTimeout(resolve, 5))
        events.push('inner cancelled')
      },
    })
    let nextCalled = false
    const chained = chainTurnStreams(
      inner,
      () => {
        nextCalled = true
        return undefined
      },
      String,
    )
    const reader = chained.getReader()
    await reader.read()
    await reader.cancel('stop')
    events.push('run cancelled')
    expect(events).toEqual(['inner cancelled', 'run cancelled'])
    expect(nextCalled).toBe(false)
  })
})

describe('follow-up requests', () => {
  it('drops the original attachments, selection and goal', () => {
    const next = followUpRequest(
      {
        conversationId: 'c',
        message: 'original',
        target: { type: 'browseros' },
        attachments: [{ mediaType: 'text/plain', data: 'x', name: 'a.txt' }],
        selectedText: 'old',
        selectedTextSource: { url: 'https://a', title: 'A' },
        goal: 'set once',
      } as never,
      'next instruction',
      undefined,
    )
    expect(next).toMatchObject({ message: 'next instruction' })
    expect(next.attachments).toBeUndefined()
    expect(next.selectedText).toBeUndefined()
    expect(next.selectedTextSource).toBeUndefined()
    expect(next.goal).toBeUndefined()
  })

  it('re-reads the active tab and drops per-message page snapshots', async () => {
    const context = await refreshBrowserContext(
      {
        listPages: async () =>
          [{ tabId: 5, url: 'https://new', title: 'New' }] as never,
      },
      {
        windowId: 1,
        enabledMcpServers: ['slack'],
        activeTab: {
          id: 5,
          url: 'https://old',
          title: 'Old',
          page: { url: 'https://old', title: 'Old', headings: [], text: 'x' },
        },
        selectedTabs: [{ id: 9 }],
        tabs: [{ id: 10 }],
      },
    )
    expect(context).toEqual({
      windowId: 1,
      enabledMcpServers: ['slack'],
      activeTab: { id: 5, url: 'https://new', title: 'New' },
    })
  })

  it('keeps the last known tab when the browser cannot be read', async () => {
    const context = await refreshBrowserContext(
      {
        listPages: async () => {
          throw new Error('cdp down')
        },
      },
      { activeTab: { id: 5, url: 'https://old', title: 'Old' } },
    )
    expect(context?.activeTab).toEqual({
      id: 5,
      url: 'https://old',
      title: 'Old',
    })
  })
})
