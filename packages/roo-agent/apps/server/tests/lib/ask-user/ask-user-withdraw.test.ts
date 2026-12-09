/**
 * @license
 * Copyright 2026 Roo contributors
 */

import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { executeTool, type ToolResult } from '@roo/browser-mcp/tools/framework'
import type { UIMessageChunk } from 'ai'
import { ConversationRuns } from '../../../src/api/services/conversation-runs'
import { AskUserBroker } from '../../../src/lib/ask-user/ask-user-broker'
import { createAskUserToolFactory } from '../../../src/lib/ask-user/ask-user-tool'

const session = {
  pages: {},
  async buildForSession() {},
} as unknown as BrowserSession

function controlledSource() {
  let controller!: ReadableStreamDefaultController<UIMessageChunk>
  const stream = new ReadableStream<UIMessageChunk>({
    start(next) {
      controller = next
    },
  })
  return { stream, close: () => controller.close() }
}

/** ask_user under a client budget: hands the question back still open. */
async function askAndHandBack(broker: AskUserBroker, conversationId: string) {
  const ask = createAskUserToolFactory({ broker })({
    conversationId,
    getBrowserContext: () => undefined,
    toolCallBudgetMs: 5,
  })
  const result: ToolResult = await executeTool(
    ask,
    { question: 'Which account?' },
    { session },
  )
  expect(result.structuredContent).toMatchObject({ status: 'waiting' })
  return (result.structuredContent as { requestId: string }).requestId
}

describe('abandoned ask_user questions', () => {
  it('withdrawConversation closes only that conversation, and rejects its waits', async () => {
    const broker = new AskUserBroker()
    const mine = broker.register({
      conversationId: 'a',
      kind: 'question',
      question: 'Q1',
    })
    broker.register({ conversationId: 'b', kind: 'question', question: 'Q2' })
    const waiting = broker.wait(mine.id)
    const snapshots: number[] = []
    broker.subscribe((pending) => snapshots.push(pending.length))

    expect(broker.withdrawConversation('a')).toBe(1)
    await expect(waiting).rejects.toThrow()
    expect(broker.list().map((request) => request.conversationId)).toEqual([
      'b',
    ])
    expect(broker.get(mine.id)).toBeUndefined()
    expect(snapshots).toEqual([1])
  })

  it('drops an answer nobody collected when the conversation is withdrawn', () => {
    const broker = new AskUserBroker()
    const request = broker.register({
      conversationId: 'a',
      kind: 'question',
      question: 'Q',
    })
    expect(broker.answer(request.id, { text: 'yes' })).toEqual({ ok: true })
    broker.withdrawConversation('a')
    expect(broker.get(request.id)).toBeUndefined()
  })

  it('closes a handed-back question when its run completes', async () => {
    const broker = new AskUserBroker()
    const runs = new ConversationRuns({ askUser: broker })
    const source = controlledSource()
    await runs.start({
      conversationId: 'conv',
      messages: [],
      createStream: () => source.stream,
    })
    const id = await askAndHandBack(broker, 'conv')
    expect(broker.list('conv').map((request) => request.id)).toEqual([id])

    // The agent ends its turn without calling ask_user_wait again.
    source.close()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(runs.getSnapshot('conv')?.status).toBe('completed')
    expect(broker.list('conv')).toEqual([])
  })

  it('closes a handed-back question when the run is stopped', async () => {
    const broker = new AskUserBroker()
    const runs = new ConversationRuns({ askUser: broker })
    const source = controlledSource()
    await runs.start({
      conversationId: 'conv',
      messages: [],
      createStream: () => source.stream,
    })
    await askAndHandBack(broker, 'conv')
    await runs.stop('conv')
    expect(broker.list('conv')).toEqual([])
  })
})
