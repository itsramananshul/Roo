/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * The access mode of a CLI-agent chat through the real ChatService and
 * database: it stays with the chat, and a pick made while the agent works
 * reaches its next step. Only the CLI itself is a fake.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChatAccessMode } from '@roo/shared/schemas/agent'
import { createUIMessageStream, type UIMessage, type UIMessageChunk } from 'ai'
import { accessModeRules } from '../../../src/agent/access-mode-rules'
import { clearGoal, setGoal } from '../../../src/agent/goals'
import { ChatService } from '../../../src/api/services/chat-service'
import { ConversationRuns } from '../../../src/api/services/conversation-runs'
import type { AcpAgentStreamInput } from '../../../src/lib/agents/acp/acp-agent-runtime'
import { DbConversationStore } from '../../../src/lib/conversations/conversation-store'
import { DbRunStateStore } from '../../../src/lib/conversations/run-state-store'
import { closeDb, initializeDb } from '../../../src/lib/db'

const AGENT_ID = '4a815af8-7555-4d65-b789-3be98f567a2d'

interface Turn {
  input: AcpAgentStreamInput
  emit: (chunk: UIMessageChunk) => void
  /** Ends the turn with this reply. */
  reply: (text: string) => void
}

let dir: string
let conversationId: string
const services: ChatService[] = []

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'roo-access-mode-'))
  initializeDb({ dbPath: join(dir, 'roo.sqlite') })
  conversationId = crypto.randomUUID()
})

afterEach(async () => {
  clearGoal(conversationId)
  for (const service of services.splice(0)) await service.stop(conversationId)
  await settle()
  closeDb()
  rmSync(dir, { recursive: true, force: true })
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 10))

/** A server process: a second one on the same database is a restart. */
function startServer() {
  const turns: Turn[] = []
  const runtime = {
    async stream(input: AcpAgentStreamInput) {
      const messageId = crypto.randomUUID()
      return createUIMessageStream<UIMessage>({
        originalMessages: input.messages,
        generateId: () => messageId,
        execute: async ({ writer }) => {
          writer.write({ type: 'start', messageId })
          const text = await new Promise<string | undefined>((resolve) => {
            input.abortSignal?.addEventListener('abort', () =>
              resolve(undefined),
            )
            turns.push({
              input,
              emit: (chunk) => writer.write(chunk),
              reply: resolve,
            })
          })
          if (text === undefined) {
            writer.write({ type: 'abort' })
            return
          }
          writer.write({ type: 'text-start', id: 't' })
          writer.write({ type: 'text-delta', id: 't', delta: text })
          writer.write({ type: 'text-end', id: 't' })
          writer.write({ type: 'finish', finishReason: 'stop' })
        },
        onFinish: async ({ messages, isAborted }) => {
          await input.onFinish?.({ messages, isAborted })
        },
      })
    },
    async warm() {},
    close: mock(async () => true),
  }
  const runs = new ConversationRuns()
  const service = new ChatService({
    sessionStore: {
      get: () => undefined,
      set: () => {},
      remove: () => false,
      delete: async () => false,
      count: () => 0,
    } as never,
    browser: {
      resolveTabIds: mock(async () => new Map<number, number>()),
      listPages: mock(async () => []),
    } as never,
    browserMcp: {
      createLease: mock(() => ({
        token: 'lease',
        updateBrowserContext: () => {},
        revoke: () => {},
      })),
    } as never,
    serverPort: 9100,
    acpAgentStore: {
      get: mock(async () => ({
        id: AGENT_ID,
        name: 'Claude Code',
        type: 'claude' as const,
        workingDirectory: '/agent',
        createdAt: 1,
        updatedAt: 1,
      })),
    },
    acpRuntime: runtime as never,
    conversationRuns: runs,
    memory: {
      retrieve: mock(async () => undefined),
      learn: mock(async () => {}),
    } as never,
  })
  services.push(service)

  const turn = async (index: number): Promise<Turn> => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (turns[index]) return turns[index]
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    throw new Error(`Turn ${index} did not start`)
  }
  const send = async (
    message: string,
    accessMode?: ChatAccessMode,
    extra = {},
  ) => {
    const response = await service.processMessage(
      {
        target: { type: 'claude', agentId: AGENT_ID },
        conversationId,
        message,
        accessMode,
        persist: true,
        memoryEnabled: false,
        mode: 'agent',
        isScheduledTask: false,
        ...extra,
      } as never,
      new AbortController().signal,
    )
    return response.text()
  }
  return { service, runs, turns, turn, send }
}

function promptOf(turn: Turn): string {
  return (turn.input.messages.at(-1)?.parts ?? [])
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('')
}

const openTool = (id: string): UIMessageChunk => ({
  type: 'tool-input-available',
  toolCallId: id,
  toolName: 'click',
  input: {},
  dynamic: true,
})
const closeTool = (id: string): UIMessageChunk => ({
  type: 'tool-output-available',
  toolCallId: id,
  output: 'ok',
  dynamic: true,
})

describe('the access mode of a chat', () => {
  it('is saved with the chat and still known after a server restart', async () => {
    const server = startServer()
    const done = server.send('hello', 'manual')
    ;(await server.turn(0)).reply('hi')
    await done
    expect(await server.service.getAccessMode(conversationId)).toBe('manual')

    const restarted = startServer()
    expect(await restarted.service.getAccessMode(conversationId)).toBe('manual')
  })

  it('can be picked between messages, before and after a restart', async () => {
    const server = startServer()
    const done = server.send('hello', 'full')
    ;(await server.turn(0)).reply('hi')
    await done
    expect(await server.service.setAccessMode(conversationId, 'auto')).toBe(
      true,
    )
    const restarted = startServer()
    expect(await restarted.service.getAccessMode(conversationId)).toBe('auto')
    expect(
      await restarted.service.setAccessMode(conversationId, 'manual'),
    ).toBe(true)
    expect(await startServer().service.getAccessMode(conversationId)).toBe(
      'manual',
    )
  })

  it('has none for a chat the server does not know', async () => {
    const { service } = startServer()
    expect(await service.getAccessMode(conversationId)).toBeUndefined()
    expect(await service.setAccessMode(conversationId, 'auto')).toBe(false)
  })

  it('of an incognito or scheduled chat is not written to disk', async () => {
    for (const extra of [{ persist: false }, { isScheduledTask: true }]) {
      conversationId = crypto.randomUUID()
      const server = startServer()
      const done = server.send('hello', 'full', extra)
      const turn = await server.turn(0)
      expect(await server.service.setAccessMode(conversationId, 'manual')).toBe(
        true,
      )
      // The run goes on in the new mode all the same.
      const second = await server.turn(1)
      expect(turn.input.accessMode).toBe('full')
      expect(second.input.accessMode).toBe('manual')
      second.reply('hi')
      await done

      expect(await new DbConversationStore().get(conversationId)).toBeNull()
      expect(await new DbRunStateStore().get(conversationId)).toBeUndefined()
      expect(
        await startServer().service.getAccessMode(conversationId),
      ).toBeUndefined()
    }
  })
})

describe('changing the access mode while a CLI agent works', () => {
  it('goes on in the new mode at once when no step is under way', async () => {
    const server = startServer()
    const done = server.send('audit the page', 'full')
    const first = await server.turn(0)
    await server.service.setAccessMode(conversationId, 'manual')

    const second = await server.turn(1)
    expect(first.input.abortSignal?.aborted).toBe(true)
    expect(second.input.accessMode).toBe('manual')
    expect(promptOf(second)).toContain(accessModeRules('manual'))
    second.reply('done')
    await done

    const saved = await new DbConversationStore().get(conversationId)
    expect(saved?.accessMode).toBe('manual')
    // The note is the server's, so it is neither shown nor the chat's title.
    expect(
      saved?.messages.find((message) =>
        JSON.stringify(message.parts).includes('changed the access mode'),
      )?.metadata,
    ).toEqual({ accessModeChanged: true })
    expect(saved?.lastUserMessage).toBe('audit the page')
  })

  it('lets the step under way finish, and starts no other in the old mode', async () => {
    const server = startServer()
    const done = server.send('audit the page', 'full')
    const first = await server.turn(0)
    first.emit(openTool('a'))
    await settle()
    await server.service.setAccessMode(conversationId, 'auto')
    await settle()
    expect(first.input.abortSignal?.aborted).toBe(false)

    first.emit(closeTool('a'))
    const second = await server.turn(1)
    expect(first.input.abortSignal?.aborted).toBe(true)
    expect(second.input.accessMode).toBe('auto')
    second.reply('done')
    await done
  })

  it('does not wait for a sub-agent call that stays open', async () => {
    const server = startServer()
    const done = server.send('audit the page', 'full')
    const first = await server.turn(0)
    first.emit(openTool('sub-agent'))
    first.emit(openTool('inner'))
    await settle()
    await server.service.setAccessMode(conversationId, 'manual')
    first.emit(closeTool('inner'))
    const second = await server.turn(1)
    expect(second.input.accessMode).toBe('manual')
    second.reply('done')
    await done
  })

  it('runs "Up next" messages in the mode picked last', async () => {
    const server = startServer()
    const done = server.send('audit the page', 'full')
    const first = await server.turn(0)
    first.emit(openTool('a'))
    await settle()
    server.runs.enqueueSteer(conversationId, 'check the footer too')
    await server.service.setAccessMode(conversationId, 'manual')
    first.emit(closeTool('a'))

    const second = await server.turn(1)
    expect(second.input.accessMode).toBe('manual')
    // His own message, with the rules kept out of the text the chat shows.
    expect(promptOf(second)).toContain('check the footer too')
    second.reply('done')
    await done
    const saved = await new DbConversationStore().get(conversationId)
    expect(saved?.lastUserMessage).toBe('check the footer too')
  })

  it('keeps a goal going in the new mode', async () => {
    const server = startServer()
    const done = server.send('watch the price', 'full')
    await server.turn(0)
    setGoal(conversationId, 'buy it under 100')
    await server.service.setAccessMode(conversationId, 'manual')
    const second = await server.turn(1)
    expect(second.input.accessMode).toBe('manual')
    clearGoal(conversationId)
    second.reply('done')
    await done
  })

  it('leaves the run alone when the same mode is picked again', async () => {
    const server = startServer()
    const done = server.send('audit the page', 'auto')
    const first = await server.turn(0)
    await server.service.setAccessMode(conversationId, 'auto')
    await settle()
    expect(first.input.abortSignal?.aborted).toBe(false)
    first.reply('done')
    await done
    expect(server.turns).toHaveLength(1)
  })

  it('Stop after a change starts nothing new', async () => {
    const server = startServer()
    const done = server.send('audit the page', 'full')
    const first = await server.turn(0)
    first.emit(openTool('a'))
    await settle()
    await server.service.setAccessMode(conversationId, 'manual')
    expect(await server.service.stop(conversationId)).toBe(true)
    await done
    await settle()
    expect(server.turns).toHaveLength(1)
    expect(await server.service.getAccessMode(conversationId)).toBe('manual')
  })

  it('a run resumed after a restart continues in the mode picked last', async () => {
    const store = new DbRunStateStore()
    await store.begin({
      conversationId,
      runId: 'r1',
      mode: 'acp',
      userRequest: 'audit the page',
      request: { message: 'audit the page', accessMode: 'full' },
      resumeCount: 0,
      startedAt: Date.now(),
    })
    await startServer().service.setAccessMode(conversationId, 'manual')
    expect((await store.get(conversationId))?.request).toMatchObject({
      message: 'audit the page',
      accessMode: 'manual',
    })
  })
})
