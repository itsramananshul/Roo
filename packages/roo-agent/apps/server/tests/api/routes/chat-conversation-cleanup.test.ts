/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Deleting a conversation from History runs the chat service's own cleanup,
 * so its live run stops instead of continuing (and being resumed later).
 */

import { describe, expect, it } from 'bun:test'
import type { UIMessageChunk } from 'ai'
import { createChatRoutes } from '../../../src/api/routes/chat'
import { ConversationRuns } from '../../../src/api/services/conversation-runs'

describe('/chat conversation cleanup', () => {
  it('hands out a cleanup that stops the conversation’s live run', async () => {
    const runs = new ConversationRuns()
    const conversationId = crypto.randomUUID()
    await runs.start({
      conversationId,
      messages: [],
      createStream: () => new ReadableStream<UIMessageChunk>({ start() {} }),
    })
    expect(runs.getSnapshot(conversationId)?.status).toBe('running')

    let cleanup: ((conversationId: string) => Promise<void>) | undefined
    createChatRoutes({
      browser: {} as never,
      browserMcp: {} as never,
      serverPort: 9000,
      conversationRuns: runs,
      registerConversationCleanup: (registered) => {
        cleanup = registered
      },
    })
    if (!cleanup) throw new Error('no cleanup registered')

    await cleanup(conversationId)
    expect(runs.getSnapshot(conversationId)).toBeUndefined()
    expect(runs.runningConversationIds()).toEqual([])
  })
  it('removes what CLI agents saved of a conversation not used since a restart', async () => {
    const deleted: string[] = []
    let cleanup: ((conversationId: string) => Promise<void>) | undefined
    createChatRoutes({
      browser: {} as never,
      browserMcp: {} as never,
      serverPort: 9000,
      acpRuntime: {
        deleteConversation: async (id: string) => {
          deleted.push(id)
        },
      } as never,
      registerConversationCleanup: (registered) => {
        cleanup = registered
      },
    })
    if (!cleanup) throw new Error('no cleanup registered')

    const conversationId = crypto.randomUUID()
    await cleanup(conversationId)
    expect(deleted).toEqual([conversationId])
  })
})
