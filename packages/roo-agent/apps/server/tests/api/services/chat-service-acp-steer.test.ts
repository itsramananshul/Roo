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

import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { AcpxError } from '@roo/acpx-ai-provider'
import { createUIMessageStream, type UIMessage, type UIMessageChunk } from 'ai'
import {
  clearGoal,
  GOAL_CONTINUE_MESSAGE,
  GOAL_MANUAL_RULE,
  getGoal,
  setGoal,
} from '../../../src/agent/goals'
import { latestUserTurn } from '../../../src/agent/steering'
import {
  ChatService,
  type ChatServiceDeps,
} from '../../../src/api/services/chat-service'
import { ConversationRuns } from '../../../src/api/services/conversation-runs'
import type { AcpAgentStreamInput } from '../../../src/lib/agents/acp/acp-agent-runtime'
import { logger } from '../../../src/lib/logger'

const AGENT_ID = '4a815af8-7555-4d65-b789-3be98f567a2d'

interface Turn {
  input: AcpAgentStreamInput
  /** Ends the turn with this reply. */
  reply: (text: string) => void
  /** Ends the turn with a provider error, after `said` if that is given. */
  fail: (error?: string, said?: string) => void
  started: Promise<void>
}

function fixture(deps: Partial<ChatServiceDeps> = {}) {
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
      let fail!: Turn['fail']
      let begun = ''
      const replied = new Promise<string | Error>((resolve) => {
        reply = resolve
        fail = (error = 'usage limit reached', said = '') => {
          begun = said
          resolve(new Error(error))
        }
      })
      let markStarted!: () => void
      const started = new Promise<void>((resolve) => {
        markStarted = resolve
      })
      const turn: Turn = { input, reply, fail, started }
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
          if (text instanceof Error) {
            if (begun) {
              const id = `${messageId}-t`
              writer.write({ type: 'text-start', id })
              writer.write({ type: 'text-delta', id, delta: begun })
            }
            writer.write({ type: 'error', errorText: text.message })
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
    endAfterStop: mock(() => {}),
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
        updateTurn: () => {},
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
      getAccessMode: mock(async () => undefined),
      save: mock(async () => ({}) as never),
    },
    // Without these the access mode can't be read, and every run asks first.
    runStates: {
      get: async () => undefined,
      begin: async () => {},
      updateProgress: async () => {},
      finish: async () => {},
      delete: async () => {},
    } as never,
    conversationRuns: runs,
    memory: {
      retrieve: mock(async () => undefined),
      learn: mock(async () => {}),
    } as never,
    ...deps,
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

  it('logs a follow-up that did not start without the words of the agent', async () => {
    const key = 'fake-key-0123456789'
    const f = fixture()
    const id = newConversation()
    const lines: string[] = []
    const failure = () =>
      lines.find((line) => line.includes('Follow-up turn failed to start'))
    const warn = spyOn(logger, 'warn').mockImplementation((...entry) => {
      lines.push(JSON.stringify(entry))
    })
    // A message that arrives after the last turn becomes a run of its own.
    const take = f.runs.takeTurnSteers.bind(f.runs)
    const taking = spyOn(f.runs, 'takeTurnSteers').mockImplementation(() => {
      taking.mockRestore()
      const taken = take(id)
      f.runs.enqueueSteer(id, 'one more thing')
      f.runtime.stream = async () => {
        throw new AcpxError(`bad key ${key}`, { code: 'RUNTIME' })
      }
      return taken
    })
    try {
      const response = await f.service.processMessage(
        request(id, 'audit the page'),
        new AbortController().signal,
      )
      const done = readAll(response)
      const first = await f.nextTurn(0)
      await first.started
      first.reply('page audited')
      await done
      for (let i = 0; i < 100 && !failure(); i++) await Bun.sleep(5)
    } finally {
      warn.mockRestore()
    }
    expect(failure()).toContain('"code":"RUNTIME"')
    expect(lines.join('\n')).not.toContain(key)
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
    // The agent's process ends too, with whatever it still runs.
    expect(f.runtime.endAfterStop.mock.calls).toEqual([[AGENT_ID, id]])
    const history = f.runs.getSnapshot(id)?.messages ?? []
    const note = history.at(-1)
    expect(note?.id).toBe(queued.id)
    expect(textOf(note)).toBe('only the 2024 ones')
    expect(note?.metadata).toEqual({
      undeliveredSteer: true,
      undeliveredReason: 'stopped',
    })

    // The next turn tells the agent it never saw that message, in the newest
    // one: a running agent is sent no other.
    const next = await f.service.processMessage(
      request(id, 'start over'),
      new AbortController().signal,
    )
    const nextDone = readAll(next)
    const turn = await f.nextTurn(1)
    const [newest] = latestUserTurn(turn.input.messages)
    const prompt = textOf(newest)
    expect(prompt).toContain('Not delivered')
    expect(prompt).toContain('only the 2024 ones')
    expect(prompt).toContain('start over')
    turn.reply('ok')
    await nextDone
  })

  it.each([undefined, 'Half of it is'])(
    'has Try again after a failed run act on the message that was waiting (said: %p)',
    async (said) => {
      const f = fixture()
      const id = newConversation()
      const send = async (message: string, extra = {}) =>
        readAll(
          await f.service.processMessage(
            request(id, message, extra),
            new AbortController().signal,
          ),
        )
      const done = send('export the invoices', { messageId: 'm1' })
      const first = await f.nextTurn(0)
      await first.started
      if (!f.runs.enqueueSteer(id, 'use the EU account')) {
        throw new Error('steer was not accepted')
      }
      first.fail(undefined, said)
      await done

      const again = send('export the invoices', {
        messageId: 'm1',
        retry: true,
      })
      const second = await f.nextTurn(1)
      const [newest] = latestUserTurn(second.input.messages)
      expect(textOf(newest)).toMatch(/still counts.*\nuse the EU account/s)
      expect(textOf(newest)).not.toContain('Do not act on it')
      second.reply('exported')
      await again

      // Done now: it is not asked for a second time.
      const after = send('thanks')
      const third = await f.nextTurn(2)
      expect(third.input.messages.map(textOf).join('\n')).not.toContain(
        'still counts',
      )
      third.reply('ok')
      await after
    },
  )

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

describe('ACP steer now', () => {
  it('cancels the running prompt and starts the steer as the next turn of the same run', async () => {
    const f = fixture()
    const id = newConversation()
    const response = await f.service.processMessage(
      request(id, 'book the 9am train'),
      new AbortController().signal,
    )
    const done = readAll(response)
    const first = await f.nextTurn(0)
    await first.started
    const runId = f.runs.getSnapshot(id)?.runId

    const queued = f.runs.enqueueSteer(id, 'make it the 10am instead')
    if (!queued) throw new Error('steer was not accepted')
    expect(f.runs.interruptTurn(id)).toBe('interrupted')
    // The prompt is cancelled through the turn's signal, the same path Stop
    // uses to reach acpx, but the run's own signal is untouched.
    expect(first.input.abortSignal?.aborted).toBe(true)

    const second = await f.nextTurn(1)
    expect(textOf(second.input.messages.at(-1))).toContain(
      'make it the 10am instead',
    )
    expect(second.input.abortSignal?.aborted).toBe(false)
    expect(f.runs.getSnapshot(id)).toMatchObject({ runId, status: 'running' })
    expect(f.runs.listSteers(id)).toEqual([])
    second.reply('booked the 10am')

    const chunks = await done
    // Not a stopped or failed run: no abort marker, no error card.
    expect(chunks.filter((chunk) => chunk.type === 'abort')).toEqual([])
    expect(chunks.filter((chunk) => chunk.type === 'error')).toEqual([])
    expect(chunks.filter((chunk) => chunk.type === 'start')).toHaveLength(1)
    expect(chunks.at(-1)?.type).toBe('finish')
    expect(f.runs.getSnapshot(id)?.status).toBe('completed')
    // The agent session (and its context) is kept for the next turn.
    expect(f.runtime.close).not.toHaveBeenCalled()
    expect(f.runtime.endAfterStop).not.toHaveBeenCalled()
    expect(f.steer).not.toHaveBeenCalled()
    expect(f.turns).toHaveLength(2)

    const history = f.runs.getSnapshot(id)?.messages ?? []
    const users = history.filter((message) => message.role === 'user')
    expect(users.map(textOf)).toEqual([
      'book the 9am train',
      'make it the 10am instead',
    ])
    expect(textOf(history.at(-1))).toBe('booked the 10am')
  })

  it('does not interrupt when nothing is queued, and is idempotent', async () => {
    const f = fixture()
    const id = newConversation()
    const response = await f.service.processMessage(
      request(id, 'audit the page'),
      new AbortController().signal,
    )
    const done = readAll(response)
    const first = await f.nextTurn(0)
    await first.started

    expect(f.runs.interruptTurn(id)).toBe('nothing_queued')
    expect(first.input.abortSignal?.aborted).toBe(false)

    f.runs.enqueueSteer(id, 'skip the images')
    expect(f.runs.interruptTurn(id)).toBe('interrupted')
    expect(f.runs.interruptTurn(id)).toBe('interrupted')
    const second = await f.nextTurn(1)
    second.reply('done without images')
    await done
    expect(f.turns).toHaveLength(2)
    expect(textOf(second.input.messages.at(-1))).toContain('skip the images')
  })

  it('leaves the message queued when no turn is streaming, and it rides the next turn boundary', async () => {
    const f = fixture()
    const id = newConversation()
    setGoal(id, 'check every page')
    let releasePages!: () => void
    const pagesHeld = new Promise<void>((resolve) => {
      releasePages = resolve
    })
    let markPreparing!: () => void
    const preparing = new Promise<void>((resolve) => {
      markPreparing = resolve
    })
    // The next turn is prepared (its tab re-read) between turns.
    f.listPages.mockImplementation(async () => {
      markPreparing()
      await pagesHeld
      return [{ tabId: 7, url: 'https://now.example/page', title: 'Now' }]
    })
    const response = await f.service.processMessage(
      request(id, 'go', {
        browserContext: {
          activeTab: { id: 7, url: 'https://old.example', title: 'Old' },
        },
      }),
      new AbortController().signal,
    )
    const done = readAll(response)
    const first = await f.nextTurn(0)
    await first.started
    first.reply('first page checked')
    await preparing

    f.runs.enqueueSteer(id, 'also check the footer')
    expect(f.runs.interruptTurn(id)).toBe('queued')
    releasePages()

    const second = await f.nextTurn(1)
    await second.started
    expect(second.input.abortSignal?.aborted).toBe(false)
    expect(textOf(second.input.messages.at(-1))).not.toContain('footer')
    // Once the turn's stream is handed to the run it is interruptible, so a
    // second click does cut it short.
    await new Promise((resolve) => setTimeout(resolve, 1))
    expect(f.runs.interruptTurn(id)).toBe('interrupted')
    const third = await f.nextTurn(2)
    expect(textOf(third.input.messages.at(-1))).toContain(
      'also check the footer',
    )
    third.reply('GOAL_COMPLETE: all pages checked')
    await done
    expect(f.turns).toHaveLength(3)
    expect(f.runs.interruptTurn(id)).toBe('not_running')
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

  it('keeps queued user text clean and marks automatic goal turns as notes', async () => {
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
    first.reply('step one done')
    const second = await f.nextTurn(1)
    const prompt = textOf(second.input.messages.at(-1))
    expect(prompt.indexOf('use the EU account')).toBeGreaterThanOrEqual(0)
    expect(prompt.indexOf('use the EU account')).toBeLessThan(
      prompt.indexOf(GOAL_CONTINUE_MESSAGE),
    )
    second.reply('step two done')
    const third = await f.nextTurn(2)
    third.reply('GOAL_COMPLETE: ok')
    await done

    const users = (f.runs.getSnapshot(id)?.messages ?? []).filter(
      (message) => message.role === 'user',
    )
    expect(users.map(textOf)).toEqual([
      'start',
      'use the EU account',
      GOAL_CONTINUE_MESSAGE,
    ])
    expect(users[1]?.metadata).not.toMatchObject({ goalContinued: true })
    expect(users[2]?.metadata).toMatchObject({ goalContinued: true })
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

  it('waits for the go-ahead in Manual mode and goes on with the answer', async () => {
    const f = fixture()
    const id = newConversation()
    setGoal(id, 'empty my inbox')
    const response = await f.service.processMessage(
      request(id, 'empty my inbox', { accessMode: 'manual' }),
      new AbortController().signal,
    )
    const done = readAll(response)
    const first = await f.nextTurn(0)
    expect(textOf(first.input.messages.at(-1))).toContain(GOAL_MANUAL_RULE)
    first.reply('I would click "Delete all". May I go ahead?')
    await done
    expect(f.turns).toHaveLength(1)
    expect(getGoal(id)?.status).toBe('active')

    const answer = await f.service.processMessage(
      request(id, 'yes', { accessMode: 'manual' }),
      new AbortController().signal,
    )
    const answerDone = readAll(answer)
    const second = await f.nextTurn(1)
    expect(textOf(second.input.messages.at(-1))).toContain('empty my inbox')
    second.reply('GOAL_COMPLETE: inbox is empty')
    await answerDone
    expect(getGoal(id)?.status).toBe('complete')
  })

  it('does not finish a goal set mid-turn with the outcome of the old one', async () => {
    const f = fixture()
    const id = newConversation()
    setGoal(id, 'A: export invoices')
    const response = await f.service.processMessage(
      request(id, 'A: export invoices'),
      new AbortController().signal,
    )
    const done = readAll(response)
    const first = await f.nextTurn(0)
    await first.started
    // What the panel does for "/goal B" while the agent works.
    setGoal(id, 'B: book the flight')
    f.runs.enqueueSteer(id, 'B: book the flight')
    first.reply('Done.\nGOAL_COMPLETE: 12 invoices exported')

    const second = await f.nextTurn(1)
    expect(getGoal(id)).toMatchObject({
      text: 'B: book the flight',
      status: 'active',
    })
    expect(textOf(second.input.messages.at(-1))).toContain(
      '<goal>\nB: book the flight',
    )
    second.reply('GOAL_COMPLETE: flight booked')
    await done
    expect(getGoal(id)).toMatchObject({
      status: 'complete',
      message: 'flight booked',
    })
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

describe('the goal of a run that failed', () => {
  async function failedGoalRun() {
    const f = fixture()
    const id = newConversation()
    setGoal(id, 'collect all listings')
    const send = async (message: string, extra = {}) =>
      readAll(
        await f.service.processMessage(
          request(id, message, extra),
          new AbortController().signal,
        ),
      )
    const done = send('go', { messageId: 'go-1' })
    const first = await f.nextTurn(0)
    first.fail()
    await done
    expect(f.runs.getSnapshot(id)?.status).toBe('failed')
    return { ...f, id, send }
  }

  it('waits to be resumed instead of taking over the next message', async () => {
    const f = await failedGoalRun()
    expect(getGoal(f.id)?.status).toBe('paused')

    const done = f.send('what is the capital of France?')
    const turn = await f.nextTurn(1)
    turn.reply('Paris.')
    await done
    expect(f.turns).toHaveLength(2)
    expect(textOf(turn.input.messages.at(-1))).not.toContain('<goal>')
    expect(getGoal(f.id)?.status).toBe('paused')
  })

  it('goes on when the user tries the failed message again', async () => {
    const f = await failedGoalRun()
    const done = f.send('go', { messageId: 'go-1', retry: true })
    const turn = await f.nextTurn(1)
    expect(textOf(turn.input.messages.at(-1))).toContain(
      '<goal>\ncollect all listings',
    )
    turn.reply('GOAL_COMPLETE: 40 listings')
    await done
    expect(getGoal(f.id)?.status).toBe('complete')
  })

  it('stays paused when a later, unrelated message is tried again', async () => {
    const f = await failedGoalRun()
    const failing = f.send('unrelated', { messageId: 'other-1' })
    ;(await f.nextTurn(1)).fail()
    await failing
    const done = f.send('unrelated', { messageId: 'other-1', retry: true })
    ;(await f.nextTurn(2)).reply('answer')
    await done
    expect(f.turns).toHaveLength(3)
    expect(getGoal(f.id)?.status).toBe('paused')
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

describe('an ACP agent whose provider is busy', () => {
  /** Every wait is over at once, and noted in seconds. */
  function waiting() {
    const waits: number[] = []
    let time = Date.now()
    const outageClock = {
      now: () => time,
      sleepUntil: async (until: number) => {
        waits.push(Math.round((until - time) / 1000))
        time = until
      },
    }
    const f = fixture({ outageClock })
    const id = newConversation()
    const send = async () =>
      readAll(
        await f.service.processMessage(
          request(id, 'mail Bob'),
          new AbortController().signal,
        ),
      )
    const errors = (chunks: UIMessageChunk[]) =>
      chunks.flatMap((chunk) =>
        chunk.type === 'error' ? [chunk.errorText] : [],
      )
    return { ...f, id, waits, send, errors }
  }
  const LIMITED = 'API Error: 429 Rate limited. Please try again in 40s.'

  it('goes on from where it was, and does nothing twice', async () => {
    const f = waiting()
    const done = f.send()
    ;(await f.nextTurn(0)).fail(LIMITED, 'Mail sent. Now')
    const second = await f.nextTurn(1)
    expect(f.waits).toEqual([40])
    // It is told to go on, not asked for the mail again.
    const told = textOf(second.input.messages.at(-1))
    expect(told).toContain('Continue the task from where you stopped')
    expect(told).toContain('check before repeating it')
    second.reply('the calendar')
    const chunks = await done
    expect(f.errors(chunks)).toEqual([])
    expect(JSON.stringify(chunks)).toContain('Roo goes on by itself at')
  })

  it('gets the message again when it had not begun', async () => {
    const f = waiting()
    const done = f.send()
    ;(await f.nextTurn(0)).fail('API Error: 529 Overloaded')
    const second = await f.nextTurn(1)
    expect(textOf(second.input.messages.at(-1))).toContain('mail Bob')
    second.reply('sent')
    expect(f.errors(await done)).toEqual([])
    const shown = f.runs.getSnapshot(f.id)?.messages
    expect(shown?.map((message) => textOf(message).trim())).toEqual([
      'mail Bob',
      'sent',
    ])
  })

  it('is not asked again when only the user can help', async () => {
    const f = waiting()
    const done = f.send()
    ;(await f.nextTurn(0)).fail('Claude AI usage limit reached|1767225600')
    expect(f.errors(await done)).toEqual([
      'Claude AI usage limit reached|1767225600',
    ])
    expect(f.turns).toHaveLength(1)
    expect(f.waits).toEqual([])
  })
})

describe('an ACP agent that ends without a word', () => {
  async function run(message: string, ...replies: string[]) {
    const f = fixture()
    const id = newConversation()
    const done = f.service
      .processMessage(request(id, message), new AbortController().signal)
      .then(readAll)
    for (const [index, reply] of replies.entries()) {
      ;(await f.nextTurn(index)).reply(reply)
    }
    await done
    return f.turns.map(({ input }) => textOf(input.messages.at(-1)))
  }

  it('is told to go on, and does not get the message again', async () => {
    const told = await run('mail Bob', '', 'sent')
    expect(told).toHaveLength(2)
    expect(told[1]).toContain('Your previous reply was empty')
    expect(told[1]).not.toContain('mail Bob')
  })

  it('is left alone after a command of its own', async () => {
    expect(await run('/compact', '')).toHaveLength(1)
  })
})
