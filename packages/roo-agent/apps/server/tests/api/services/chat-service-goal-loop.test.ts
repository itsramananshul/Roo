/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { beforeEach, describe, expect, it } from 'bun:test'
import type { UIMessage, UIMessageChunk } from 'ai'
import {
  activeGoal,
  clearGoal,
  finishGoal,
  getGoal,
  setGoal,
} from '../../../src/agent/goals'
import { SessionStore } from '../../../src/agent/session-store'
import { ChatService } from '../../../src/api/services/chat-service'
import type { HydratedChatRequest } from '../../../src/api/types'

const CONVERSATION = 'goal-loop-conversation'

function request(message: string): HydratedChatRequest {
  return {
    conversationId: CONVERSATION,
    message,
    target: { type: 'browseros', providerId: 'openai' },
    provider: 'openai',
    model: 'gpt-5',
  } as unknown as HydratedChatRequest
}

function turnStream(text: string): ReadableStream<UIMessageChunk> {
  const id = crypto.randomUUID()
  return new ReadableStream<UIMessageChunk>({
    start(controller) {
      controller.enqueue({ type: 'start', messageId: id })
      controller.enqueue({ type: 'text-start', id })
      controller.enqueue({ type: 'text-delta', id, delta: text })
      controller.enqueue({ type: 'text-end', id })
      controller.enqueue({ type: 'finish' })
      controller.close()
    },
  })
}

async function collect(stream: ReadableStream<UIMessageChunk>) {
  const chunks: UIMessageChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

function textOf(chunks: UIMessageChunk[]): string {
  return chunks
    .filter(
      (chunk): chunk is { type: 'text-delta'; id: string; delta: string } =>
        chunk.type === 'text-delta',
    )
    .map((chunk) => chunk.delta)
    .join('')
}

/** Builds a service whose turns are stubbed; only the loop logic is under test. */
function serviceWithTurns(turns: string[], onTurn?: (index: number) => void) {
  const service = new ChatService({
    sessionStore: new SessionStore(),
    browserMcp: { askAboutDownloadsAgain: () => {} },
    conversationStore: { getAccessMode: async () => 'full' },
    runStates: { get: async () => undefined },
  } as never)
  const seen: string[] = []
  let index = 0
  ;(service as unknown as { runTurn: unknown }).runTurn = async (
    turnRequest: HydratedChatRequest,
  ) => {
    seen.push(turnRequest.message)
    onTurn?.(index)
    const text = turns[index] ?? 'still working'
    index += 1
    return turnStream(text)
  }
  return { service, seen }
}

const noUpdate = (_messages: UIMessage[]) => true

describe('goal run loop', () => {
  beforeEach(() => {
    clearGoal(CONVERSATION)
  })

  it('runs exactly one turn when no goal is set', async () => {
    const { service, seen } = serviceWithTurns(['done'])
    const stream = await (
      service as unknown as {
        createTurnStream: (
          request: HydratedChatRequest,
          isAcp: boolean,
          signal: AbortSignal,
          update: (messages: UIMessage[]) => boolean,
        ) => Promise<ReadableStream<UIMessageChunk>>
      }
    ).createTurnStream(
      request('do the thing'),
      false,
      new AbortController().signal,
      noUpdate,
    )

    await collect(stream)
    expect(seen).toEqual(['do the thing'])
  })

  it('re-enters the model while a goal is active, then stops when it completes', async () => {
    setGoal(CONVERSATION, 'export every invoice')
    const { service, seen } = serviceWithTurns(
      ['progress update', 'more progress'],
      (index) => {
        // The second turn reports the verified outcome.
        if (index === 1) finishGoal(CONVERSATION, 'complete', '12 PDFs')
      },
    )

    const stream = await (
      service as unknown as {
        createTurnStream: (
          request: HydratedChatRequest,
          isAcp: boolean,
          signal: AbortSignal,
          update: (messages: UIMessage[]) => boolean,
        ) => Promise<ReadableStream<UIMessageChunk>>
      }
    ).createTurnStream(
      request('start the export'),
      false,
      new AbortController().signal,
      noUpdate,
    )

    const chunks = await collect(stream)
    expect(seen).toHaveLength(2)
    expect(seen[0]).toBe('start the export')
    // The continuation is an instruction to keep going, not a summary request.
    expect(seen[1]).toContain('not complete')
    expect(textOf(chunks)).toContain('progress update')
    expect(textOf(chunks)).toContain('more progress')
  })

  it('keeps looping for as long as the goal is active', async () => {
    setGoal(CONVERSATION, 'collect all 40 listings')
    const { service, seen } = serviceWithTurns([], (index) => {
      if (index === 4) finishGoal(CONVERSATION, 'complete')
    })

    await collect(
      await (
        service as unknown as {
          createTurnStream: (
            request: HydratedChatRequest,
            isAcp: boolean,
            signal: AbortSignal,
            update: (messages: UIMessage[]) => boolean,
          ) => Promise<ReadableStream<UIMessageChunk>>
        }
      ).createTurnStream(
        request('start'),
        false,
        new AbortController().signal,
        noUpdate,
      ),
    )

    expect(seen).toHaveLength(5)
  })

  it('waits for the user after each turn in Manual mode', async () => {
    setGoal(CONVERSATION, 'empty my inbox')
    const { service, seen } = serviceWithTurns(
      ['I would click "Delete all". May I go ahead?'],
      // Ends the loop if it does go on by itself.
      (index) => {
        if (index === 2) finishGoal(CONVERSATION, 'blocked')
      },
    )

    await collect(
      await (
        service as unknown as {
          createTurnStream: (
            request: HydratedChatRequest,
            isAcp: boolean,
            signal: AbortSignal,
            update: (messages: UIMessage[]) => boolean,
          ) => Promise<ReadableStream<UIMessageChunk>>
        }
      ).createTurnStream(
        { ...request('empty my inbox'), accessMode: 'manual' },
        false,
        new AbortController().signal,
        noUpdate,
      ),
    )

    expect(seen).toEqual(['empty my inbox'])
    // The user's answer goes on with it.
    expect(activeGoal(CONVERSATION)?.text).toBe('empty my inbox')
  })

  it('waits for the user after suggest_app_connection instead of looping', async () => {
    setGoal(CONVERSATION, 'summarise my unread Gmail')
    const service = new ChatService({
      sessionStore: new SessionStore(),
    } as never)
    const seen: string[] = []
    ;(service as unknown as { runTurn: unknown }).runTurn = async (
      turnRequest: HydratedChatRequest,
    ) => {
      seen.push(turnRequest.message)
      if (seen.length > 1) {
        finishGoal(CONVERSATION, 'complete', 'should not run')
        return turnStream('should not run')
      }
      const id = crypto.randomUUID()
      return new ReadableStream<UIMessageChunk>({
        start(controller) {
          controller.enqueue({ type: 'start', messageId: id })
          controller.enqueue({
            type: 'tool-input-start',
            toolCallId: 'call-1',
            toolName: 'suggest_app_connection',
          })
          controller.enqueue({
            type: 'tool-input-available',
            toolCallId: 'call-1',
            toolName: 'suggest_app_connection',
            input: { appName: 'Gmail', reason: 'to read mail' },
          })
          controller.enqueue({
            type: 'tool-output-available',
            toolCallId: 'call-1',
            output: { content: [{ type: 'text', text: 'shown' }] },
          })
          controller.enqueue({
            type: 'tool-input-start',
            toolCallId: 'call-2',
            toolName: 'navigate_page',
          })
          controller.enqueue({ type: 'finish' })
          controller.close()
        },
      })
    }

    await collect(
      await (
        service as unknown as {
          createTurnStream: (
            request: HydratedChatRequest,
            isAcp: boolean,
            signal: AbortSignal,
            update: (messages: UIMessage[]) => boolean,
          ) => Promise<ReadableStream<UIMessageChunk>>
        }
      ).createTurnStream(
        request('summarise my unread Gmail'),
        false,
        new AbortController().signal,
        noUpdate,
      ),
    )

    expect(seen).toHaveLength(1)
    expect(activeGoal(CONVERSATION)?.text).toBe('summarise my unread Gmail')
  })

  it('continues a blocked goal when the user sends their next message', async () => {
    setGoal(CONVERSATION, 'export every invoice')
    finishGoal(CONVERSATION, 'blocked', 'log in please')
    const { service, seen } = serviceWithTurns(
      ['progress update', 'exported every invoice'],
      (index) => {
        if (index === 1) finishGoal(CONVERSATION, 'complete', 'done')
      },
    )

    const response = await (
      service as unknown as {
        processMessage: (
          request: HydratedChatRequest,
          signal: AbortSignal,
        ) => Promise<Response>
      }
    ).processMessage(
      {
        ...request('I am logged in, continue'),
        persist: false,
      } as HydratedChatRequest,
      new AbortController().signal,
    )
    await response.text()

    expect(seen).toEqual([
      'I am logged in, continue',
      expect.stringContaining('not complete'),
    ])
    expect(getGoal(CONVERSATION)?.status).toBe('complete')
  })

  it('says why an empty goal reply paused the goal', async () => {
    setGoal(CONVERSATION, 'impossible')
    const service = new ChatService({
      sessionStore: new SessionStore(),
      browserMcp: { askAboutDownloadsAgain: () => {} },
      conversationStore: { getAccessMode: async () => 'full' },
      runStates: { get: async () => undefined },
    } as never)
    ;(service as unknown as { runTurn: unknown }).runTurn = async () =>
      new ReadableStream<UIMessageChunk>({
        start(controller) {
          controller.close()
        },
      })

    const response = await (
      service as unknown as {
        processMessage: (
          request: HydratedChatRequest,
          signal: AbortSignal,
        ) => Promise<Response>
      }
    ).processMessage(
      { ...request('start'), persist: false } as HydratedChatRequest,
      new AbortController().signal,
    )
    const reply = await response.text()
    expect(reply).toContain('empty reply')
    // Only Resume goes on with a paused goal; a message does not.
    expect(getGoal(CONVERSATION)?.status).toBe('paused')
    expect(reply).toContain('Press Resume')
  })

  it('does not go on with a blocked goal after Stop', async () => {
    setGoal(CONVERSATION, 'export every invoice')
    const writing = Promise.withResolvers<void>()
    const { service, seen } = serviceWithTurns(['noon'])
    const stubbed = service as unknown as {
      runTurn: (request: HydratedChatRequest) => Promise<unknown>
    }
    const reply = stubbed.runTurn
    stubbed.runTurn = async (turnRequest) => {
      if (seen.length > 0) return await reply(turnRequest)
      seen.push(turnRequest.message)
      // The agent says it is blocked and is still writing when Stop comes.
      finishGoal(CONVERSATION, 'blocked', 'log in please')
      writing.resolve()
      return new ReadableStream<UIMessageChunk>({
        start: (controller) => controller.enqueue({ type: 'start' }),
      })
    }
    const send = (message: string) =>
      service.processMessage(
        { ...request(message), persist: false } as HydratedChatRequest,
        new AbortController().signal,
      )
    const first = (await send('go on')).text().catch(() => '')
    await writing.promise
    expect(await service.stop(CONVERSATION)).toBe(true)
    await first
    expect(getGoal(CONVERSATION)?.status).toBe('paused')

    await (await send('what time is it?')).text()
    expect(seen).toEqual(['go on', 'what time is it?'])
    expect(getGoal(CONVERSATION)?.status).toBe('paused')
  })

  it('stops instead of spinning when a turn produces nothing', async () => {
    setGoal(CONVERSATION, 'impossible')
    const service = new ChatService({
      sessionStore: new SessionStore(),
    } as never)
    const seen: string[] = []
    ;(service as unknown as { runTurn: unknown }).runTurn = async (
      turnRequest: HydratedChatRequest,
    ) => {
      seen.push(turnRequest.message)
      return new ReadableStream<UIMessageChunk>({
        start(controller) {
          controller.close()
        },
      })
    }

    await collect(
      await (
        service as unknown as {
          createTurnStream: (
            request: HydratedChatRequest,
            isAcp: boolean,
            signal: AbortSignal,
            update: (messages: UIMessage[]) => boolean,
          ) => Promise<ReadableStream<UIMessageChunk>>
        }
      ).createTurnStream(
        request('start'),
        false,
        new AbortController().signal,
        noUpdate,
      ),
    )

    expect(seen).toHaveLength(1)
    // It says so: the banner offers Resume, and the next message is its own.
    expect(getGoal(CONVERSATION)?.status).toBe('paused')
  })
})
