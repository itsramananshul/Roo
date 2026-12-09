/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * ACP runs with mid-turn messages and goals, through the real ChatService and
 * ConversationRuns. The runtime fake behaves like acpx: one turn at a time per
 * session, aborted by the turn's signal, and history reported through the UI
 * stream's onFinish. It deliberately has a `steer` spy so a test can prove the
 * service never asks acpx to queue a hidden extra turn.
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
import { createUIMessageStream, type UIMessage, type UIMessageChunk } from 'ai'
import {
  clearGoal,
  GOAL_CONTINUE_MESSAGE,
  getGoal,
  setGoal,
} from '../../../src/agent/goals'
import { ChatService } from '../../../src/api/services/chat-service'
import { ConversationRuns } from '../../../src/api/services/conversation-runs'
import type { AcpAgentStreamInput } from '../../../src/lib/agents/acp/acp-agent-runtime'

const AGENT_ID = '4a815af8-7555-4d65-b789-3be98f567a2d'

interface Turn {
  input: AcpAgentStreamInput
  /** Ends the turn with this reply. */
  reply: (text: string) => void
  started: Promise<void>
}

function fixture() {
  const turns: Turn[] = []
  const waiting: Array<(turn: Turn) => void> = []
  const steer = mock(async () => true)
  let busy = false
  const runtime = {
    steer,
    async stream(input: AcpAgentStreamInput) {
      if (busy) throw new Error('session busy')
      busy = true
      let reply!: (text: string) => void
      const replied = new Promise<string>((resolve) => {
        reply = resolve
      })
      let markStarted!: () => void
      const started = new Promise<void>((resolve) => {
        markStarted = resolve
      })
      const turn: Turn = { input, reply, started }
      turns.push(turn)
      waiting.shift()?.(turn)
      const messageId = crypto.randomUUID()
      return createUIMessageStream<UIMessage>({
        originalMessages: input.messages,
        generateId: () => messageId,
        execute: async ({ writer }) => {
          writer.write({ type: 'start', messageId })
          markStarted()
          const aborted = new Promise<undefined>((resolve) => {
            if (input.abortSignal?.aborted) resolve(undefined)
            input.abortSignal?.addEventListener('abort', () =>
              resolve(undefined),
            )
          })
          const text = await Promise.race([replied, aborted])
          if (text === undefined) {
            writer.write({ type: 'abort' })
            return
          }
          writer.write({ type: 'text-start', id: `${messageId}-t` })
          writer.write({
            type: 'text-delta',
            id: `${messageId}-t`,
            delta: text,
          })
          writer.write({ type: 'text-end', id: `${messageId}-t` })
          writer.write({ type: 'finish', finishReason: 'stop' })
        },
        onFinish: async ({ messages, isAborted }) => {
          busy = false
          await input.onFinish?.({ messages, isAborted })
        },
      })
    },
    async warm() {},
    close: mock(async () => true),
  }
  const runs = new ConversationRuns()
  const listPages = mock(async () => [
    { tabId: 7, url: 'https://now.example/page', title: 'Now' },
  ])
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
      listPages,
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
    conversationStore: {
      get: mock(async () => null),
      save: mock(async () => ({}) as never),
    },
    conversationRuns: runs,
    memory: {
      retrieve: mock(async () => undefined),
      learn: mock(async () => {}),
    } as never,
  })
  /** Resolves with the next turn the runtime starts (or the latest one). */
  const nextTurn = (index: number) =>
    turns[index]
      ? Promise.resolve(turns[index] as Turn)
      : new Promise<Turn>((resolve) => waiting.push(resolve))
  services.add(service)
  return { service, runs, runtime, steer, turns, nextTurn, listPages }
}

/** Every service a test made, so no run outlives its test. */
const services = new Set<ChatService>()

function request(conversationId: string, message: string, extra = {}) {
  return {
    target: { type: 'claude', agentId: AGENT_ID },
    conversationId,
    message,
    persist: false,
    memoryEnabled: false,
    mode: 'agent',
    isScheduledTask: false,
    ...extra,
  } as never
}

async function readAll(response: Response): Promise<UIMessageChunk[]> {
  const text = await response.text()
  return text
    .split('\n')
    .filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]')
    .map((line) => JSON.parse(line.slice(6)) as UIMessageChunk)
}

function textOf(message: UIMessage | undefined): string {
  return (message?.parts ?? [])
    .filter((part) => part.type === 'text')
    .map((part) => (part as { text: string }).text)
    .join('')
}

const conversations: string[] = []
function newConversation(): string {
  const id = crypto.randomUUID()
  conversations.push(id)
  return id
}

afterEach(async () => {
  const ids = conversations.splice(0)
  for (const id of ids) clearGoal(id)
  for (const service of services) {
    for (const id of ids) await service.stop(id)
  }
  services.clear()
})

describe('ACP steering', () => {
  it('keeps a mid-turn message queued and sends it as the next turn of the same run', async () => {
    const f = fixture()
    const id = newConversation()
    const response = await f.service.processMessage(
      request(id, 'audit the page'),
      new AbortController().signal,
    )
    const done = readAll(response)
    const first = await f.nextTurn(0)
    await first.started
    const runId = f.runs.getSnapshot(id)?.runId

    const queued = f.runs.enqueueSteer(id, 'check the footer too')
    if (!queued) throw new Error('steer was not accepted')
    // Still the user's: visible in the queue and editable, never handed to
    // acpx's "steer" mode (which would queue a hidden, unstoppable turn).
    await Promise.resolve()
    expect(f.runs.listSteers(id)).toEqual([
      expect.objectContaining({ id: queued.id, state: 'queued' }),
    ])
    expect(f.runs.editSteer(id, queued.id, 'check the header too').ok).toBe(
      true,
    )
    expect(f.steer).not.toHaveBeenCalled()

    first.reply('page audited')
    const second = await f.nextTurn(1)
    expect(textOf(second.input.messages.at(-1))).toContain(
      'check the header too',
    )
    expect(f.runs.getSnapshot(id)?.runId).toBe(runId)
    expect(f.runs.listSteers(id)).toEqual([])
    second.reply('header checked')

    const chunks = await done
    // One assistant message for the client: a second `start` with a new id
    // would make ai@7 push another copy of the streaming message.
    expect(chunks.filter((chunk) => chunk.type === 'start')).toHaveLength(1)
    expect(chunks.filter((chunk) => chunk.type === 'finish')).toHaveLength(1)
    expect(chunks.at(-1)?.type).toBe('finish')
    expect(f.turns).toHaveLength(2)
    expect(f.steer).not.toHaveBeenCalled()

    const history = f.runs.getSnapshot(id)?.messages ?? []
    expect(history.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
    ])
    expect(textOf(history[2])).toBe('check the header too')
  })

  it('Stop ends the run without running the queued message and keeps it as undelivered', async () => {
    const f = fixture()
    const id = newConversation()
    const response = await f.service.processMessage(
      request(id, 'download the reports'),
      new AbortController().signal,
    )
    const done = readAll(response)
    const first = await f.nextTurn(0)
    await first.started
    const queued = f.runs.enqueueSteer(id, 'only the 2024 ones')
    if (!queued) throw new Error('steer was not accepted')

    expect(await f.service.stop(id)).toBe(true)
    await done
    await new Promise((resolve) => setTimeout(resolve, 5))

    expect(f.turns).toHaveLength(1)
    expect(f.steer).not.toHaveBeenCalled()
    expect(f.runs.getSnapshot(id)?.status).toBe('aborted')
    const history = f.runs.getSnapshot(id)?.messages ?? []
    const note = history.at(-1)
    expect(note?.id).toBe(queued.id)
    expect(textOf(note)).toBe('only the 2024 ones')
    expect(note?.metadata).toEqual({ undeliveredSteer: true })

    // The next turn tells the agent it never saw that message.
    const next = await f.service.processMessage(
      request(id, 'start over'),
      new AbortController().signal,
    )
    const nextDone = readAll(next)
    const turn = await f.nextTurn(1)
    const prompt = turn.input.messages.find(
      (message) => message.id === queued.id,
    )
    expect(textOf(prompt)).toContain('Not delivered')
    turn.reply('ok')
    await nextDone
  })

  it('strips the original attachments and selection from a follow-up turn and refreshes the tab', async () => {
    const f = fixture()
    const id = newConversation()
    const response = await f.service.processMessage(
      request(id, 'summarise this', {
        selectedText: 'old selection',
        selectedTextSource: { url: 'https://old.example', title: 'Old' },
        attachments: [
          {
            mediaType: 'text/plain',
            data: `data:text/plain;base64,${btoa('notes')}`,
            name: 'notes.txt',
          },
        ],
        browserContext: {
          activeTab: {
            id: 7,
            url: 'https://old.example/page',
            title: 'Old',
            page: {
              url: 'https://old.example/page',
              title: 'Old',
              headings: [],
              text: 'STALE PAGE TEXT',
            },
          },
        },
      }),
      new AbortController().signal,
    )
    const done = readAll(response)
    const first = await f.nextTurn(0)
    await first.started
    f.runs.enqueueSteer(id, 'and translate it')
    first.reply('summary')
    const second = await f.nextTurn(1)
    second.reply('translated')
    await done

    const promptText = textOf(second.input.messages.at(-1))
    expect(promptText).toContain('and translate it')
    expect(promptText).not.toContain('old selection')
    expect(promptText).not.toContain('notes.txt')
    expect(promptText).not.toContain('STALE PAGE TEXT')
    expect(second.input.browserContext?.activeTab?.url).toBe(
      'https://now.example/page',
    )
    expect(
      second.input.messages.at(-1)?.parts.some((part) => part.type === 'file'),
    ).toBe(false)
  })
})

describe('ACP goal loop', () => {
  it('prepends queued messages to the next goal turn and ends on a marker from this turn', async () => {
    const f = fixture()
    const id = newConversation()
    setGoal(id, 'export every invoice')
    const response = await f.service.processMessage(
      request(id, 'start'),
      new AbortController().signal,
    )
    const done = readAll(response)
    const first = await f.nextTurn(0)
    await first.started
    f.runs.enqueueSteer(id, 'use the EU account')
    // A marker quoted mid-message is not an outcome.
    first.reply(
      'Plan: I will write GOAL_COMPLETE: when finished.\nStep one done.\nStep two done.\nStep three done.\nStep four done.',
    )
    const second = await f.nextTurn(1)
    const message = textOf(second.input.messages.at(-1))
    expect(message.indexOf('use the EU account')).toBeGreaterThanOrEqual(0)
    expect(message.indexOf('use the EU account')).toBeLessThan(
      message.indexOf(GOAL_CONTINUE_MESSAGE),
    )
    second.reply('All 12 exported.\nGOAL_COMPLETE: 12 invoices exported')
    const chunks = await done

    expect(f.turns).toHaveLength(2)
    expect(getGoal(id)).toMatchObject({
      status: 'complete',
      message: '12 invoices exported',
    })
    expect(chunks.filter((chunk) => chunk.type === 'start')).toHaveLength(1)
  })

  it('does not read the goal outcome from an earlier turn', async () => {
    const f = fixture()
    const id = newConversation()
    // An older conversation that once completed a goal.
    const first = f.service.processMessage(
      request(id, 'old task'),
      new AbortController().signal,
    )
    const oldTurn = await f.nextTurn(0)
    oldTurn.reply('Done.\nGOAL_COMPLETE: old goal finished')
    await readAll(await first)

    setGoal(id, 'a new goal')
    const response = await f.service.processMessage(
      request(id, 'start the new goal'),
      new AbortController().signal,
    )
    const done = readAll(response)
    const turn = await f.nextTurn(1)
    // A turn that produced only a tool call: no assistant text of its own.
    turn.reply('')
    const third = await f.nextTurn(2)
    expect(getGoal(id)?.status).toBe('active')
    expect(textOf(third.input.messages.at(-1))).toContain(GOAL_CONTINUE_MESSAGE)
    third.reply('GOAL_BLOCKED: need the 2FA code')
    await done
    expect(getGoal(id)).toMatchObject({
      status: 'blocked',
      message: 'need the 2FA code',
    })
  })

  it('switches into the goal loop when a goal is set while a turn is running', async () => {
    const f = fixture()
    const id = newConversation()
    const response = await f.service.processMessage(
      request(id, 'look around'),
      new AbortController().signal,
    )
    const done = readAll(response)
    const first = await f.nextTurn(0)
    await first.started
    setGoal(id, 'find the cheapest flight')
    first.reply('looked around')
    const second = await f.nextTurn(1)
    expect(textOf(second.input.messages.at(-1))).toContain(
      GOAL_CONTINUE_MESSAGE,
    )
    second.reply('GOAL_COMPLETE: found it')
    await done
    expect(getGoal(id)?.status).toBe('complete')
  })

  it('pauses the goal on Stop so the next message does not re-enter the loop', async () => {
    const f = fixture()
    const id = newConversation()
    setGoal(id, 'collect all listings')
    const response = await f.service.processMessage(
      request(id, 'go'),
      new AbortController().signal,
    )
    const done = readAll(response)
    const first = await f.nextTurn(0)
    await first.started
    await f.service.stop(id)
    await done
    expect(getGoal(id)?.status).toBe('paused')

    const next = await f.service.processMessage(
      request(id, 'unrelated question'),
      new AbortController().signal,
    )
    const nextDone = readAll(next)
    const turn = await f.nextTurn(1)
    turn.reply('answer')
    await nextDone
    expect(f.turns).toHaveLength(2)
  })
})

describe('goal bookkeeping around runs', () => {
  it('leaves the goal untouched when the request is refused with 409', async () => {
    const f = fixture()
    const id = newConversation()
    const response = await f.service.processMessage(
      request(id, 'first'),
      new AbortController().signal,
    )
    const done = readAll(response)
    const first = await f.nextTurn(0)
    await first.started

    const refused = await f.service.processMessage(
      request(id, 'second', { goal: 'a goal that must not stick' }),
      new AbortController().signal,
    )
    expect(refused.status).toBe(409)
    expect(getGoal(id)).toBeUndefined()

    first.reply('done')
    await done
  })

  it('applies a goal carried by an admitted request', async () => {
    const f = fixture()
    const id = newConversation()
    const response = await f.service.processMessage(
      request(id, 'go', { goal: 'ship it' }),
      new AbortController().signal,
    )
    const done = readAll(response)
    const first = await f.nextTurn(0)
    expect(getGoal(id)).toMatchObject({ text: 'ship it', status: 'active' })
    first.reply('GOAL_COMPLETE: shipped')
    await done
  })

  it('clears the goal when the conversation is deleted', async () => {
    const f = fixture()
    const id = newConversation()
    setGoal(id, 'something')
    await f.service.deleteSession(id)
    expect(getGoal(id)).toBeUndefined()
  })
})
