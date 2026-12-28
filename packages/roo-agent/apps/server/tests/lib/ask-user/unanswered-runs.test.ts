/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { NOBODY_ANSWERED_TEXT } from '@roo/shared/constants/tool-results'
import type { UIMessageChunk } from 'ai'
import { createAskUserRoutes } from '../../../src/api/routes/ask-user'
import { ConversationRuns } from '../../../src/api/services/conversation-runs'
import { AskUserBroker } from '../../../src/lib/ask-user/ask-user-broker'
import { endUnansweredRuns } from '../../../src/lib/ask-user/unanswered-runs'

const LIMIT_MS = 60
const CHAT = 'chat-1'

let stopWatching = () => {}
afterEach(() => stopWatching())

/** A run whose agent has asked something and waits. */
async function waitingRun({
  scheduled,
  ...clock
}: {
  scheduled: boolean
  limitMs?: number
  checkEveryMs?: number
  now?: () => number
}) {
  const broker = new AskUserBroker()
  const runs = new ConversationRuns({ askUser: broker })
  stopWatching = endUnansweredRuns({
    broker,
    activeRun: (id) => runs.activeRun(id),
    stop: (id, error) => runs.stop(id, error),
    limitMs: LIMIT_MS,
    ...clock,
  })
  await runs.start({
    conversationId: CHAT,
    messages: [],
    panelsVisible: !scheduled,
    createStream: () => new ReadableStream<UIMessageChunk>(),
  })
  const chunks = Bun.readableStreamToArray(runs.subscribe(CHAT))
  const { request, answer } = broker.ask({
    conversationId: CHAT,
    kind: 'question',
    question: 'Which account?',
  })
  answer.catch(() => {})
  return { broker, runs, chunks, request, answer }
}

describe('a run that waits for an answer', () => {
  it('ends when it is a scheduled one and nobody answers', async () => {
    const { broker, runs, chunks } = await waitingRun({ scheduled: true })
    expect(await chunks).toEqual([
      { type: 'error', errorText: NOBODY_ANSWERED_TEXT },
    ])
    expect(runs.getSnapshot(CHAT)?.status).toBe('aborted')
    expect(broker.list()).toEqual([])
  })

  it('counts the time the computer slept', async () => {
    let slept = 0
    const { chunks, broker } = await waitingRun({
      scheduled: true,
      limitMs: 60 * 60_000,
      checkEveryMs: 5,
      now: () => Date.now() + slept,
    })
    await Bun.sleep(30)
    expect(broker.list()).toHaveLength(1)
    slept = 60 * 60_000
    expect(await chunks).toEqual([
      { type: 'error', errorText: NOBODY_ANSWERED_TEXT },
    ])
  })

  it('goes on when it is answered in time', async () => {
    const { broker, runs, request, answer } = await waitingRun({
      scheduled: true,
    })
    broker.answer(request.id, { text: 'Work' })
    await answer
    await Bun.sleep(LIMIT_MS * 2)
    expect(runs.getSnapshot(CHAT)?.status).toBe('running')
  })

  it('waits as long as it takes in a chat of the user', async () => {
    const { broker, runs } = await waitingRun({ scheduled: false })
    await Bun.sleep(LIMIT_MS * 2)
    expect(runs.getSnapshot(CHAT)?.status).toBe('running')
    expect(broker.list()).toHaveLength(1)
  })

  it('tells the app when the user stopped it, and takes the question back', async () => {
    const { broker, runs, chunks } = await waitingRun({ scheduled: true })
    await runs.stop(CHAT)
    expect(await chunks).toEqual([{ type: 'abort' }])
    expect(broker.list()).toEqual([])
  })

  it('names the scheduled run that asks', async () => {
    const { broker, request } = await waitingRun({ scheduled: true })
    const other = broker.register({
      conversationId: 'chat-2',
      kind: 'question',
      question: 'Which file?',
    })
    const routes = createAskUserRoutes({
      broker,
      scheduledRunOf: (chat) => (chat === CHAT ? 'run-1' : undefined),
    })
    const { requests } = await (await routes.request('/pending')).json()
    expect(requests).toEqual([{ ...request, scheduledRunId: 'run-1' }, other])

    const response = await routes.request('/events')
    const reader = response.body?.getReader()
    if (!reader) throw new Error('no event stream')
    const decoder = new TextDecoder()
    const next = async () => {
      const { value } = await reader.read()
      return JSON.parse(decoder.decode(value).replace(/^data: /, '')) as {
        requests: unknown[]
      }
    }
    expect((await next()).requests).toEqual([
      { ...request, scheduledRunId: 'run-1' },
      other,
    ])
    await reader.cancel()
  })
})
