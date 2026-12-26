/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * The access mode of a CLI-agent chat through the real ChatService and
 * database: it stays with the chat, and a pick made while the agent works
 * reaches its next step. Only the CLI itself is a fake.
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChatAccessMode } from '@roo/shared/schemas/agent'
import { createUIMessageStream, type UIMessage, type UIMessageChunk } from 'ai'
import { accessModeRules } from '../../../src/agent/access-mode-rules'
import { clearGoal, setGoal } from '../../../src/agent/goals'
import {
  ChatService,
  UNREADABLE_MODE,
} from '../../../src/api/services/chat-service'
import { ConversationRuns } from '../../../src/api/services/conversation-runs'
import type {
  BrowserToolLeaseInput,
  BrowserToolLeaseTurn,
} from '../../../src/api/services/mcp/browser-mcp-module'
import type { AcpAgentStreamInput } from '../../../src/lib/agents/acp/acp-agent-runtime'
import { askUserBroker } from '../../../src/lib/ask-user/ask-user-broker'
import { DbConversationStore } from '../../../src/lib/conversations/conversation-store'
import { DbRunStateStore } from '../../../src/lib/conversations/run-state-store'
import { closeDb, initializeDb } from '../../../src/lib/db'

const AGENT_ID = '4a815af8-7555-4d65-b789-3be98f567a2d'

interface Turn {
  input: AcpAgentStreamInput
  /** The mode its tool calls saw when it started. */
  leaseMode: ChatAccessMode | undefined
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
      const leaseMode = leaseModes.get(input.conversationId)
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
              leaseMode,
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
    endAfterStop: () => {},
  }
  const runs = new ConversationRuns()
  /** The mode each chat's tool calls see, also the ones already running. */
  const leaseModes = new Map<string, ChatAccessMode | undefined>()
  const hooks = { onPrepare: async () => {} }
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
      createLease: mock((input: BrowserToolLeaseInput) => {
        leaseModes.set(input.conversationId, input.accessMode)
        return {
          token: 'lease',
          updateBrowserContext: () => {},
          updateTurn: ({ accessMode }: BrowserToolLeaseTurn) =>
            leaseModes.set(input.conversationId, accessMode),
          revoke: () => {},
        }
      }),
    } as never,
    serverPort: 9100,
    acpAgentStore: {
      get: mock(async () => {
        await hooks.onPrepare()
        return {
          id: AGENT_ID,
          name: 'Claude Code',
          type: 'claude' as const,
          workingDirectory: '/agent',
          createdAt: 1,
          updatedAt: 1,
        }
      }),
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
  return { service, runs, turns, turn, send, leaseModes, hooks }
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

const hydrate = async (stored: Record<string, unknown>) => ({
  ok: true as const,
  request: stored as never,
})

/** A run that was going when the server stopped, in a chat with these modes. */
async function interruptedRun(
  runMode: ChatAccessMode,
  chatMode: ChatAccessMode,
  request = {},
) {
  await new DbConversationStore().save({
    id: conversationId,
    messages: [
      { id: 'u', role: 'user', parts: [{ type: 'text', text: 'audit it' }] },
    ],
    targetType: 'claude',
    agentId: AGENT_ID,
    accessMode: chatMode,
  })
  await new DbRunStateStore().begin({
    conversationId,
    runId: 'r1',
    mode: 'acp',
    userRequest: 'audit it',
    request: {
      target: { type: 'claude', agentId: AGENT_ID },
      conversationId,
      message: 'audit it',
      accessMode: runMode,
      persist: true,
      memoryEnabled: false,
      mode: 'agent',
      isScheduledTask: false,
      ...request,
    },
    progress: { saved: true, tabs: [] },
    resumeCount: 0,
    startedAt: Date.now(),
  })
}

const savedMode = async () =>
  (await new DbConversationStore().get(conversationId))?.accessMode

describe('an access mode that cannot be read', () => {
  /** Makes reading the mode fail, until the returned function is called. */
  function unreadable(what: 'chat' | 'run' = 'chat') {
    const fail = () => Promise.reject(new Error('database is locked'))
    const spy =
      what === 'chat'
        ? spyOn(DbConversationStore.prototype, 'getAccessMode')
        : spyOn(DbRunStateStore.prototype, 'get')
    spy.mockImplementation(fail)
    return () => spy.mockRestore()
  }
  const savedChat = (accessMode: ChatAccessMode) =>
    new DbConversationStore().save({
      id: conversationId,
      messages: [
        { id: 'u', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
      ],
      targetType: 'claude',
      agentId: AGENT_ID,
      accessMode,
    })

  for (const what of ['chat', 'run'] as const) {
    it(`has the agent ask, and stays as it was (${what})`, async () => {
      await savedChat('auto')
      const server = startServer()
      const readable = unreadable(what)
      try {
        expect(await server.service.getAccessMode(conversationId)).toBe(
          UNREADABLE_MODE,
        )
        const done = server.send('hello', 'full')
        const turn = await server.turn(0)
        expect(turn.input.accessMode).toBe('manual')
        expect(turn.leaseMode).toBe('manual')
        turn.reply('hi')
        await done
      } finally {
        readable()
      }
      expect(await savedMode()).toBe('auto')
      expect(await server.service.getAccessMode(conversationId)).toBe('auto')

      const next = server.send('more', 'full')
      const turn = await server.turn(1)
      expect(turn.input.accessMode).toBe('auto')
      turn.reply('ok')
      await next
      expect(await savedMode()).toBe('auto')
    })
  }

  it('counts for downloads before the first turn has begun, too', async () => {
    await savedChat('auto')
    for (const what of ['readable', 'unreadable'] as const) {
      const server = startServer()
      const readable = what === 'unreadable' ? unreadable() : () => {}
      const { save } = DbConversationStore.prototype
      const modes: unknown[] = []
      const saving = spyOn(DbConversationStore.prototype, 'save')
      saving.mockImplementation(function (this: DbConversationStore, input) {
        modes.push(server.runs.activeRun(conversationId)?.accessMode)
        return save.call(this, input)
      })
      try {
        const done = server.send('hello', 'full')
        const turn = await server.turn(0)
        expect(modes[0]).toBe(what === 'unreadable' ? 'manual' : 'auto')
        turn.reply('hi')
        await done
      } finally {
        saving.mockRestore()
        readable()
      }
    }
  })

  it('gives way to a pick, also while the agent works', async () => {
    await savedChat('auto')
    const server = startServer()
    const readable = unreadable()
    try {
      const done = server.send('hello', 'full')
      const first = await server.turn(0)
      expect(first.input.accessMode).toBe('manual')
      await server.service.setAccessMode(conversationId, 'full')
      const second = await server.turn(1)
      expect(second.input.accessMode).toBe('full')
      second.reply('hi')
      await done
      expect(await server.service.getAccessMode(conversationId)).toBe('full')
    } finally {
      readable()
    }
    expect(await savedMode()).toBe('full')
  })

  it('is not replaced by what a view sent that could not read it', async () => {
    await savedChat('full')
    const server = startServer()
    const readable = unreadable()
    expect(await server.service.getAccessMode(conversationId)).toBe(
      UNREADABLE_MODE,
    )
    readable()
    const done = server.send('hello', 'manual')
    const turn = await server.turn(0)
    expect(turn.input.accessMode).toBe('manual')
    turn.reply('hi')
    await done
    expect(await savedMode()).toBe('full')
    expect(await server.service.getAccessMode(conversationId)).toBe('full')
  })

  it('is used again by a run that a restart interrupts', async () => {
    await savedChat('auto')
    const readable = unreadable()
    const server = startServer()
    void server.send('hello', 'full').catch(() => undefined)
    await server.turn(0)
    readable()

    const restarted = startServer()
    await restarted.service.resumeInterruptedRuns(hydrate)
    const resumed = await restarted.turn(0)
    expect(resumed.input.accessMode).toBe('auto')
    resumed.reply('done')
    await settle()
    expect(await savedMode()).toBe('auto')
  })

  it('has a resumed run ask too', async () => {
    await interruptedRun('full', 'full')
    const readable = unreadable()
    try {
      const server = startServer()
      await server.service.resumeInterruptedRuns(hydrate)
      const resumed = await server.turn(0)
      expect(resumed.input.accessMode).toBe('manual')
      resumed.reply('done')
      await settle()
    } finally {
      readable()
    }
    expect(await savedMode()).toBe('full')
  })

  it('does not hold up a scheduled run, which nobody watches', async () => {
    const readable = unreadable()
    try {
      const server = startServer()
      const done = server.send('hello', 'full', { isScheduledTask: true })
      const turn = await server.turn(0)
      expect(turn.input.accessMode).toBe('full')
      turn.reply('hi')
      await done
    } finally {
      readable()
    }
  })
})

describe('only a pick loosens the access mode of a chat', () => {
  it('not a follow-up run, nor its resume after a restart', async () => {
    const server = startServer()
    const done = server.send('audit the page', 'full')
    await server.turn(0)
    await server.service.setAccessMode(conversationId, 'manual')
    const second = await server.turn(1)
    // Queued when the run has just looked for messages for the last time.
    const take = server.runs.takeTurnSteers.bind(server.runs)
    server.runs.takeTurnSteers = (id) => {
      server.runs.takeTurnSteers = take
      const taken = take(id)
      server.runs.enqueueSteer(id, 'check the footer too')
      return taken
    }
    second.reply('done')
    await done
    const followUp = await server.turn(2)
    expect(promptOf(followUp)).toContain('check the footer too')
    expect(followUp.input.accessMode).toBe('manual')
    const record = await new DbRunStateStore().get(conversationId)
    expect(record?.request.accessMode).toBe('manual')

    const restarted = startServer()
    await restarted.service.resumeInterruptedRuns(hydrate)
    const resumed = await restarted.turn(0)
    expect(resumed.input.accessMode).toBe('manual')
    resumed.reply('done')
    await settle()
    expect(await savedMode()).toBe('manual')
  })

  it('not a run being resumed while the user picks a mode', async () => {
    await interruptedRun('full', 'full')
    const server = startServer()
    await server.service.resumeInterruptedRuns(async (stored) => {
      expect(await server.service.setAccessMode(conversationId, 'manual')).toBe(
        true,
      )
      return hydrate(stored)
    })
    const resumed = await server.turn(0)
    expect(resumed.input.accessMode).toBe('manual')
    resumed.reply('done')
    await settle()
    expect(await server.service.getAccessMode(conversationId)).toBe('manual')
    expect(await savedMode()).toBe('manual')
  })

  it('not a resumed run whose record is older than the chat', async () => {
    await interruptedRun('full', 'manual')
    const server = startServer()
    expect(await server.service.getAccessMode(conversationId)).toBe('manual')
    await server.service.resumeInterruptedRuns(hydrate)
    const resumed = await server.turn(0)
    expect(resumed.input.accessMode).toBe('manual')
    resumed.reply('done')
    await settle()
    expect(await savedMode()).toBe('manual')
  })

  it('not a run that cannot be resumed', async () => {
    await interruptedRun('manual', 'full')
    await startServer().service.resumeInterruptedRuns(async () => ({
      ok: false,
      reason: 'provider_unavailable',
    }))
    expect(await savedMode()).toBe('manual')
  })

  it('knows the mode of a first message a restart cut off', async () => {
    await interruptedRun('manual', 'full')
    await new DbConversationStore().delete(conversationId)
    const { service } = startServer()
    expect(await service.getAccessMode(conversationId)).toBe('manual')
    expect(await service.setAccessMode(conversationId, 'auto')).toBe(true)
    expect(await startServer().service.getAccessMode(conversationId)).toBe(
      'auto',
    )
  })

  it('not a message that still carries an older mode', async () => {
    const server = startServer()
    const first = server.send('hello', 'full')
    ;(await server.turn(0)).reply('hi')
    await first
    await server.service.setAccessMode(conversationId, 'manual')
    const second = server.send('more', 'full')
    const turn = await server.turn(1)
    expect(turn.input.accessMode).toBe('manual')
    turn.reply('ok')
    await second
    expect(await savedMode()).toBe('manual')

    // The same after a restart, when only the disk knows.
    const restarted = startServer()
    const third = restarted.send('and more', 'full')
    const last = await restarted.turn(0)
    expect(last.input.accessMode).toBe('manual')
    last.reply('ok')
    await third
    // His pick does.
    await restarted.service.setAccessMode(conversationId, 'full')
    const fourth = restarted.send('go', 'full')
    const free = await restarted.turn(1)
    expect(free.input.accessMode).toBe('full')
    free.reply('ok')
    await fourth
  })

  it('saves a stricter mode before the first step is saved', async () => {
    const server = startServer()
    const first = server.send('hello', 'full')
    ;(await server.turn(0)).reply('hi')
    await first
    const second = server.send('more', 'manual')
    const turn = await server.turn(1)
    await settle()
    expect(await savedMode()).toBe('manual')
    turn.reply('ok')
    await second
  })
})

describe('a question that is open while the access mode changes', () => {
  /** The agent waits for an answer inside a tool call. */
  async function asking(
    mode: ChatAccessMode,
    kind: 'question' | 'approval' | 'takeover',
  ) {
    const server = startServer()
    const done = server.send('book it', mode)
    const first = await server.turn(0)
    first.emit(openTool('ask'))
    await settle()
    const { answer } = askUserBroker.ask({
      conversationId,
      kind,
      question: 'Go on?',
    })
    const answered = answer.then(
      (response) => {
        first.emit(closeTool('ask'))
        return response
      },
      () => undefined,
    )
    return { server, done, answered }
  }

  it('is answered by a switch to Full access, and the agent goes on', async () => {
    for (const mode of ['manual', 'auto'] as const) {
      for (const kind of ['approval', 'question'] as const) {
        conversationId = crypto.randomUUID()
        const { server, done, answered } = await asking(mode, kind)
        await server.service.setAccessMode(conversationId, 'full')
        expect(await answered).toMatchObject(
          kind === 'approval'
            ? { kind, approved: true }
            : { kind, answer: expect.stringContaining('Full access') },
        )
        expect(askUserBroker.list(conversationId)).toEqual([])
        const second = await server.turn(1)
        expect(second.input.accessMode).toBe('full')
        second.reply('done')
        await done
      }
    }
  })

  it('stays open for any other change, and in other chats', async () => {
    const { server, done, answered } = await asking('manual', 'approval')
    const other = askUserBroker.register({
      conversationId: crypto.randomUUID(),
      kind: 'approval',
      question: 'Other chat?',
    })
    await server.service.setAccessMode(conversationId, 'auto')
    expect(askUserBroker.list(conversationId)).toHaveLength(1)
    await server.service.setAccessMode(conversationId, 'full')
    await answered
    expect(askUserBroker.get(other.id)).toBeDefined()
    askUserBroker.withdrawConversation(other.conversationId as string)
    ;(await server.turn(1)).reply('done')
    await done
  })

  it('stays open when only the user can finish it in the tab', async () => {
    const { server, done, answered } = await asking('manual', 'takeover')
    await server.service.setAccessMode(conversationId, 'full')
    const [request] = askUserBroker.list(conversationId)
    expect(request?.kind).toBe('takeover')
    askUserBroker.answer(request?.id as string, { done: true })
    expect(await answered).toMatchObject({ done: true })
    ;(await server.turn(1)).reply('done')
    await done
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
    ).toMatchObject({ accessModeChanged: true })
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

  it('does not take more input for the step under way for a new step', async () => {
    const server = startServer()
    const done = server.send('audit the page', 'full')
    const first = await server.turn(0)
    first.emit(openTool('a'))
    await settle()
    await server.service.setAccessMode(conversationId, 'auto')
    first.emit(openTool('a'))
    await settle()
    expect(first.input.abortSignal?.aborted).toBe(false)

    first.emit(closeTool('a'))
    ;(await server.turn(1)).reply('done')
    await done
  })

  it('reaches the tool call under way, in this chat only', async () => {
    const server = startServer()
    const other = conversationId
    const otherDone = server.send('other task', 'manual')
    const otherTurn = await server.turn(0)
    conversationId = crypto.randomUUID()
    const done = server.send('audit the page', 'full')
    const first = await server.turn(1)
    first.emit(openTool('a'))
    await settle()
    for (const mode of ['manual', 'auto', 'full', 'manual'] as const) {
      await server.service.setAccessMode(conversationId, mode)
      expect(server.leaseModes.get(conversationId)).toBe(mode)
      expect(server.leaseModes.get(other)).toBe('manual')
    }
    expect(first.input.abortSignal?.aborted).toBe(false)
    expect(server.turns).toHaveLength(2)

    first.emit(closeTool('a'))
    ;(await server.turn(2)).reply('done')
    await done
    otherTurn.reply('done')
    await otherDone
  })

  it('is not undone in the tools by a turn that was being prepared', async () => {
    const server = startServer()
    server.hooks.onPrepare = async () => {
      server.hooks.onPrepare = async () => {}
      await server.service.setAccessMode(conversationId, 'manual')
    }
    const done = server.send('audit the page', 'full')
    expect((await server.turn(0)).leaseMode).toBe('manual')
    const second = await server.turn(1)
    expect(second.input.accessMode).toBe('manual')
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

describe('what a CLI agent asks during a turn', () => {
  it('is answered by the mode the chat is in then, for the whole run', async () => {
    const { service, turn, send } = startServer()
    const reply = send('go', 'manual')
    const first = await turn(0)
    const { permissions } = first.input
    expect(permissions?.accessMode()).toBe('manual')
    expect(permissions?.unattended).toBe(false)

    first.emit(openTool('a'))
    await service.setAccessMode(conversationId, 'full')
    expect(permissions?.accessMode()).toBe('full')
    first.emit(closeTool('a'))
    const second = await turn(1)
    expect(second.input.permissions?.runId).toBe(permissions?.runId ?? '')
    second.reply('done')
    await reply

    const next = send('and now', 'manual')
    const third = await turn(2)
    expect(third.input.permissions?.runId).not.toBe(permissions?.runId ?? '')
    third.reply('done')
    await next
  })

  it('brings a note typed with the answer as the next message', async () => {
    const { turn, send } = startServer()
    const reply = send('go', 'manual')
    const first = await turn(0)
    first.input.permissions?.onNote?.('use bun instead')
    first.reply('ok')
    const second = await turn(1)
    expect(promptOf(second)).toContain('use bun instead')
    second.reply('done')
    await reply
  })

  it('has nobody to answer it in a scheduled task', async () => {
    const { turn, send } = startServer()
    const reply = send('go', 'manual', { isScheduledTask: true })
    const first = await turn(0)
    expect(first.input.permissions?.unattended).toBe(true)
    first.reply('done')
    await reply
  })
})
