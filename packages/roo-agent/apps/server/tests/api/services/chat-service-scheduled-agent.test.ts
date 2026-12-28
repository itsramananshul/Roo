/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * A scheduled task on a coding agent works like one on a model: on its own
 * background page, and with nothing of it left when the run is over.
 */

import { describe, expect, it, mock } from 'bun:test'
import type { UIMessageChunk } from 'ai'
import { ChatService } from '../../../src/api/services/chat-service'
import type { AcpAgentStreamInput } from '../../../src/lib/agents/acp/acp-agent-runtime'

const AGENT_ID = '4a815af8-7555-4d65-b789-3be98f567a2d'
const PAGE = { pageId: 77, tabId: 412, windowId: 11, url: 'about:blank' }

function fixture() {
  const turns: AcpAgentStreamInput[] = []
  const controllers: ReadableStreamDefaultController<UIMessageChunk>[] = []
  const revoke = mock(() => {})
  const closePage = mock(async (_pageId: number) => {})
  const newPage = mock(async () => PAGE.pageId)
  const close = mock(async () => true)
  const discard = mock(async (_agentId: string, _conversationId: string) => {})
  const service = new ChatService({
    sessionStore: {
      get: () => undefined,
      delete: async () => false,
      count: () => 0,
    } as never,
    browser: {
      newPage,
      closePage,
      listPages: async () => [{ ...PAGE, title: 'Report' }],
      resolveTabIds: async () => new Map<number, number>(),
    } as never,
    browserMcp: {
      createLease: () => ({
        token: 'lease',
        updateBrowserContext: () => {},
        revoke,
      }),
    } as never,
    serverPort: 9100,
    acpAgentStore: {
      get: async () => ({
        id: AGENT_ID,
        name: 'Fake agent',
        type: 'custom' as const,
        createdAt: 1,
        updatedAt: 1,
      }),
    },
    acpRuntime: {
      async stream(input: AcpAgentStreamInput) {
        input.abortSignal?.throwIfAborted()
        turns.push(input)
        return new ReadableStream<UIMessageChunk>({
          start(controller) {
            controllers.push(controller)
          },
        })
      },
      async warm() {},
      close,
      endAfterStop: () => {},
      discard,
    } as never,
    conversationStore: {
      get: async () => null,
      save: async () => {},
      getAccessMode: async () => undefined,
      setAccessMode: async () => false,
    } as never,
  })

  const conversationId = crypto.randomUUID()
  const start = (isScheduledTask = true) =>
    service.processMessage(
      {
        target: { type: 'custom', agentId: AGENT_ID },
        conversationId,
        message: 'send the report',
        isScheduledTask,
        persist: false,
      } as never,
      new AbortController().signal,
    )
  /** The agent ends its turn; a run without another turn is over then. */
  const endTurn = async () => {
    const controller = controllers.at(-1)
    controller?.enqueue({ type: 'text-start', id: 'reply' })
    controller?.enqueue({ type: 'text-delta', id: 'reply', delta: 'Done' })
    controller?.enqueue({ type: 'text-end', id: 'reply' })
    controller?.enqueue({ type: 'finish', finishReason: 'stop' })
    controller?.close()
    await Bun.sleep(5)
  }
  return {
    service,
    conversationId,
    turns,
    start,
    endTurn,
    newPage,
    closePage,
    close,
    discard,
    revoke,
  }
}

function promptOf(turn: AcpAgentStreamInput | undefined): string {
  const part = turn?.messages.at(-1)?.parts[0]
  return part?.type === 'text' ? part.text : ''
}

describe('ChatService scheduled task on a coding agent', () => {
  it('works on a background page of its own and says so to the agent', async () => {
    const run = fixture()
    await run.start()

    expect(run.newPage).toHaveBeenCalledWith('about:blank', {
      background: true,
    })
    expect(run.turns[0]).toMatchObject({
      scheduled: true,
      persist: false,
      browserContext: {
        windowId: PAGE.windowId,
        activeTab: { id: PAGE.tabId, pageId: PAGE.pageId },
      },
    })
    const prompt = promptOf(run.turns[0])
    expect(prompt).toContain('scheduled background task')
    expect(prompt).toContain(`page ID \`${PAGE.pageId}\``)
    expect(run.closePage).not.toHaveBeenCalled()
  })

  it('keeps nothing of a finished run', async () => {
    const run = fixture()
    await run.start()
    await run.endTurn()

    expect(run.closePage.mock.calls).toEqual([[PAGE.pageId]])
    expect(run.discard.mock.calls).toEqual([[AGENT_ID, run.conversationId]])
    expect(run.revoke).toHaveBeenCalledTimes(1)
    expect(run.service.isAcpSession(run.conversationId)).toBe(false)
  })

  it('keeps nothing of a stopped run', async () => {
    const run = fixture()
    await run.start()
    expect(await run.service.stop(run.conversationId)).toBe(true)
    await Bun.sleep(5)

    expect(run.turns[0]?.abortSignal?.aborted).toBe(true)
    expect(run.closePage.mock.calls).toEqual([[PAGE.pageId]])
    expect(run.discard).toHaveBeenCalledWith(AGENT_ID, run.conversationId)
    expect(run.service.isAcpSession(run.conversationId)).toBe(false)
  })

  it('is stopped when its agent is deleted, and keeps nothing', async () => {
    const run = fixture()
    const response = await run.start()
    expect(run.service.runningAgentIds()).toEqual([AGENT_ID])
    await run.service.stopAgentRuns(AGENT_ID)
    await Bun.sleep(5)

    // Told as a stop; a stream that only ends would have the task run again.
    expect(await response.text()).toContain('"type":"abort"')
    expect(run.turns[0]?.abortSignal?.aborted).toBe(true)
    expect(run.closePage.mock.calls).toEqual([[PAGE.pageId]])
    expect(run.discard).toHaveBeenCalledWith(AGENT_ID, run.conversationId)
    expect(run.service.isAcpSession(run.conversationId)).toBe(false)
  })

  it('answers a Stop only when the agent is gone', async () => {
    const run = fixture()
    let gone = () => {}
    const ending = new Promise<void>((resolve) => {
      gone = resolve
    })
    run.discard.mockImplementation(() => ending)
    await run.start()
    let answered = false
    const stop = run.service.endRun(run.conversationId).then((stopped) => {
      answered = true
      return stopped
    })
    await Bun.sleep(5)
    expect(answered).toBe(false)
    gone()
    expect(await stop).toBe(true)
    expect(run.closePage.mock.calls).toEqual([[PAGE.pageId]])
  })

  it('closes a page that opens only after the run was stopped', async () => {
    const run = fixture()
    let open = (_pageId: number) => {}
    run.newPage.mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          open = resolve
        }),
    )
    const started = run.start().catch(() => undefined)
    await Bun.sleep(5)
    expect(await run.service.stop(run.conversationId)).toBe(true)
    expect(run.closePage).not.toHaveBeenCalled()

    open(PAGE.pageId)
    await started
    await Bun.sleep(5)
    expect(run.turns).toHaveLength(0)
    expect(run.closePage.mock.calls).toEqual([[PAGE.pageId]])
  })

  it('stays on its page and in its session for a further turn', async () => {
    const run = fixture()
    await run.start()
    await run.service.steer(run.conversationId, 'and the summary')
    await run.endTurn()

    expect(run.turns).toHaveLength(2)
    expect(run.turns[1]?.browserContext?.activeTab?.pageId).toBe(PAGE.pageId)
    expect(run.newPage).toHaveBeenCalledTimes(1)
    expect(run.discard).not.toHaveBeenCalled()
    expect(run.closePage).not.toHaveBeenCalled()

    await run.endTurn()
    expect(run.discard).toHaveBeenCalledTimes(1)
    expect(run.closePage).toHaveBeenCalledTimes(1)
  })

  it('leaves a chat its session and opens no page for it', async () => {
    const run = fixture()
    await run.start(false)
    await run.endTurn()

    expect(run.newPage).not.toHaveBeenCalled()
    expect(run.turns[0]?.scheduled).toBeFalsy()
    expect(promptOf(run.turns[0])).not.toContain('scheduled')
    expect(run.discard).not.toHaveBeenCalled()
    expect(run.close).not.toHaveBeenCalled()
    expect(run.revoke).not.toHaveBeenCalled()
    expect(run.service.isAcpSession(run.conversationId)).toBe(true)
  })
})
