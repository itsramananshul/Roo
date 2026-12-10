/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Queue semantics for mid-run instructions: ids, listing, and the race rules
 * that make an edit or cancel refuse once the agent already has the text.
 */

import { describe, expect, it } from 'bun:test'
import type { UIMessageChunk } from 'ai'
import { ConversationRuns } from '../../../src/api/services/conversation-runs'

describe('ConversationRuns steer queue', () => {
  it('lists queued steers with ids and timestamps, oldest first', async () => {
    const { runs, source } = await startRun('conv-list')

    const first = runs.enqueueSteer('conv-list', '  open the docs  ')
    const second = runs.enqueueSteer('conv-list', 'then the changelog')

    expect(first?.text).toBe('open the docs')
    expect(first?.state).toBe('queued')
    expect(typeof first?.createdAt).toBe('number')
    expect(runs.listSteers('conv-list').map((steer) => steer.id)).toEqual([
      first?.id,
      second?.id,
    ])

    source.close()
  })

  it('keeps a client-supplied id and treats a retried POST as the same steer', async () => {
    const { runs, source } = await startRun('conv-idem')
    const id = '00000000-0000-4000-8000-0000000000aa'

    expect(runs.enqueueSteer('conv-idem', 'first', id)?.id).toBe(id)
    expect(runs.enqueueSteer('conv-idem', 'first', id)?.id).toBe(id)
    expect(runs.listSteers('conv-idem')).toHaveLength(1)

    source.close()
  })

  it('edits and cancels a steer that is still queued', async () => {
    const { runs, source } = await startRun('conv-edit')
    const steer = runs.enqueueSteer('conv-edit', 'rename it to foo')
    const other = runs.enqueueSteer('conv-edit', 'and save')
    if (!steer || !other) throw new Error('steer was not queued')

    const edited = runs.editSteer('conv-edit', steer.id, 'rename it to bar')
    expect(edited).toMatchObject({
      ok: true,
      steer: { text: 'rename it to bar' },
    })

    expect(runs.cancelSteer('conv-edit', other.id).ok).toBe(true)
    expect(runs.takeSteers('conv-edit')).toEqual(['rename it to bar'])

    source.close()
  })

  it('refuses an edit or cancel once the model path has taken the steer', async () => {
    const { runs, source } = await startRun('conv-taken')
    const steer = runs.enqueueSteer('conv-taken', 'use the second result')
    if (!steer) throw new Error('steer was not queued')

    expect(runs.takeSteers('conv-taken')).toEqual(['use the second result'])

    expect(runs.editSteer('conv-taken', steer.id, 'use the third')).toEqual({
      ok: false,
      reason: 'delivered',
    })
    expect(runs.cancelSteer('conv-taken', steer.id)).toEqual({
      ok: false,
      reason: 'delivered',
    })
    expect(runs.listSteers('conv-taken')).toEqual([])

    source.close()
  })

  it('answers not_found for an id it never queued', async () => {
    const { runs, source } = await startRun('conv-unknown')
    expect(runs.cancelSteer('conv-unknown', 'nope')).toEqual({
      ok: false,
      reason: 'not_found',
    })
    expect(runs.editSteer('conv-missing', 'nope', 'x')).toEqual({
      ok: false,
      reason: 'not_found',
    })
    source.close()
  })

  it('locks a steer while an asynchronous consumer is delivering it', async () => {
    const source = controlledSource()
    const runs = new ConversationRuns()
    let settle!: (consumed: boolean) => void

    await runs.start({
      conversationId: 'conv-acp',
      messages: [],
      createStream: (_signal, _runId, _update, steer) => {
        steer.register(
          () =>
            new Promise<boolean>((resolve) => {
              settle = resolve
            }),
        )
        return source.stream
      },
    })

    const steer = runs.enqueueSteer('conv-acp', 'also check mobile')
    if (!steer) throw new Error('steer was not queued')
    expect(steer.state).toBe('delivering')
    expect(runs.editSteer('conv-acp', steer.id, 'x')).toEqual({
      ok: false,
      reason: 'delivering',
    })

    // A refused hand-off returns it to the queue, editable again.
    settle(false)
    await flush()
    expect(runs.listSteers('conv-acp')[0]?.state).toBe('queued')
    expect(runs.editSteer('conv-acp', steer.id, 'also check tablet').ok).toBe(
      true,
    )

    source.close()
  })

  it('removes a steer the asynchronous consumer accepted and reports it delivered', async () => {
    const source = controlledSource()
    const runs = new ConversationRuns()

    await runs.start({
      conversationId: 'conv-acp-ok',
      messages: [],
      createStream: (_signal, _runId, _update, steer) => {
        steer.register(async () => true)
        return source.stream
      },
    })

    const steer = runs.enqueueSteer('conv-acp-ok', 'switch to dark mode')
    if (!steer) throw new Error('steer was not queued')
    await flush()

    expect(runs.listSteers('conv-acp-ok')).toEqual([])
    expect(runs.cancelSteer('conv-acp-ok', steer.id)).toEqual({
      ok: false,
      reason: 'delivered',
    })

    source.close()
  })

  it('hands edited leftovers to the next turn and reports them delivered afterwards', async () => {
    const source = controlledSource()
    const runs = new ConversationRuns()
    const leftovers: string[][] = []

    await runs.start({
      conversationId: 'conv-settle',
      messages: [],
      createStream: () => source.stream,
      onSettled: (_status, texts) => {
        leftovers.push(texts)
      },
    })

    const steer = runs.enqueueSteer('conv-settle', 'draft')
    if (!steer) throw new Error('steer was not queued')
    runs.editSteer('conv-settle', steer.id, 'final wording')
    source.close()
    await waitFor(() => leftovers.length > 0)

    expect(leftovers).toEqual([['final wording']])
    expect(runs.listSteers('conv-settle')).toEqual([])
    expect(runs.cancelSteer('conv-settle', steer.id)).toEqual({
      ok: false,
      reason: 'delivered',
    })
  })

  it('refuses to queue once the run has ended', async () => {
    const { runs, source } = await startRun('conv-ended')
    source.close()
    await waitFor(() => runs.getSnapshot('conv-ended')?.status !== 'running')
    expect(runs.enqueueSteer('conv-ended', 'too late')).toBeUndefined()
    expect(runs.listSteers('conv-ended')).toEqual([])
  })
})

describe('ConversationRuns steer now', () => {
  it('aborts the turn once, keeps the run, and hands the queue to the next turn', async () => {
    const source = controlledSource()
    const runs = new ConversationRuns()
    let interrupts = 0
    let runSignal!: AbortSignal
    await runs.start({
      conversationId: 'conv-now',
      messages: [],
      createStream: (signal, _runId, _update, steer) => {
        runSignal = signal
        steer.onInterrupt(() => {
          interrupts += 1
          return true
        })
        return source.stream
      },
    })
    const runId = runs.getSnapshot('conv-now')?.runId

    runs.enqueueSteer('conv-now', 'switch to the other account')
    expect(runs.interruptTurn('conv-now')).toBe('interrupted')
    // A second click while the first is landing changes nothing.
    expect(runs.interruptTurn('conv-now')).toBe('interrupted')
    expect(interrupts).toBe(1)
    expect(runSignal.aborted).toBe(false)
    expect(runs.getSnapshot('conv-now')).toMatchObject({
      runId,
      status: 'running',
    })

    // A model step of the unwinding turn must not take the queue.
    expect(runs.takeSteers('conv-now')).toEqual([])
    expect(runs.takeTurnSteers('conv-now')).toEqual([
      'switch to the other account',
    ])
    // Delivered: steps drain again, and a later interrupt is a fresh one.
    runs.enqueueSteer('conv-now', 'and log out after')
    expect(runs.takeSteers('conv-now')).toEqual(['and log out after'])
    runs.enqueueSteer('conv-now', 'one more')
    expect(runs.interruptTurn('conv-now')).toBe('interrupted')
    expect(interrupts).toBe(2)

    source.close()
  })

  it('does nothing when nothing is queued or nothing is running', async () => {
    const source = controlledSource()
    const runs = new ConversationRuns()
    let interrupts = 0
    await runs.start({
      conversationId: 'conv-idle-now',
      messages: [],
      createStream: (_signal, _runId, _update, steer) => {
        steer.onInterrupt(() => {
          interrupts += 1
          return true
        })
        return source.stream
      },
    })

    expect(runs.interruptTurn('conv-idle-now')).toBe('nothing_queued')
    const steer = runs.enqueueSteer('conv-idle-now', 'cancel me')
    if (!steer) throw new Error('steer was not queued')
    runs.cancelSteer('conv-idle-now', steer.id)
    expect(runs.interruptTurn('conv-idle-now')).toBe('nothing_queued')
    expect(runs.interruptTurn('conv-unknown-now')).toBe('not_running')
    expect(interrupts).toBe(0)

    source.close()
    await waitFor(() => runs.getSnapshot('conv-idle-now')?.status !== 'running')
    expect(runs.interruptTurn('conv-idle-now')).toBe('not_running')
    expect(runs.steerNow('conv-idle-now', steer.id)).toEqual({
      ok: false,
      reason: 'not_running',
    })
  })

  it('leaves the message queued when no turn can be cut short', async () => {
    const source = controlledSource()
    const runs = new ConversationRuns()
    await runs.start({
      conversationId: 'conv-between',
      messages: [],
      // Between turns (or while one is prepared) the interrupter declines.
      createStream: (_signal, _runId, _update, steer) => {
        steer.onInterrupt(() => false)
        return source.stream
      },
    })

    runs.enqueueSteer('conv-between', 'use the staging site')
    expect(runs.interruptTurn('conv-between')).toBe('queued')
    // Not reserved for a next turn: the next model step still delivers it.
    expect(runs.takeSteers('conv-between')).toEqual(['use the staging site'])

    // A run without an interrupter (a stream that predates steer now).
    const { runs: plain, source: plainSource } = await startRun('conv-plain')
    plain.enqueueSteer('conv-plain', 'x')
    expect(plain.interruptTurn('conv-plain')).toBe('queued')

    source.close()
    plainSource.close()
  })

  it('promotes a queued chip, refusing unknown and delivered ids', async () => {
    const source = controlledSource()
    const runs = new ConversationRuns()
    let interrupts = 0
    await runs.start({
      conversationId: 'conv-chip',
      messages: [],
      createStream: (_signal, _runId, _update, steer) => {
        steer.onInterrupt(() => {
          interrupts += 1
          return true
        })
        return source.stream
      },
    })

    const early = runs.enqueueSteer('conv-chip', 'already folded in')
    if (!early) throw new Error('steer was not queued')
    // A model step delivered it before the click landed: never twice.
    expect(runs.takeSteers('conv-chip')).toEqual(['already folded in'])
    expect(runs.steerNow('conv-chip', early.id)).toEqual({
      ok: false,
      reason: 'delivered',
    })
    expect(runs.steerNow('conv-chip', 'nope')).toEqual({
      ok: false,
      reason: 'not_found',
    })
    expect(interrupts).toBe(0)

    const chip = runs.enqueueSteer('conv-chip', 'skip the survey')
    if (!chip) throw new Error('steer was not queued')
    expect(runs.steerNow('conv-chip', chip.id)).toMatchObject({
      ok: true,
      interrupted: true,
      steer: { id: chip.id, text: 'skip the survey' },
    })
    expect(runs.steerNow('conv-chip', chip.id)).toMatchObject({
      ok: true,
      interrupted: true,
    })
    expect(interrupts).toBe(1)

    source.close()
  })

  it('clears a pending interrupt when the run settles', async () => {
    const source = controlledSource()
    const runs = new ConversationRuns()
    const leftovers: string[][] = []
    await runs.start({
      conversationId: 'conv-settle-now',
      messages: [],
      createStream: (_signal, _runId, _update, steer) => {
        steer.onInterrupt(() => true)
        return source.stream
      },
      onSettled: (_status, texts) => {
        leftovers.push(texts)
      },
    })
    runs.enqueueSteer('conv-settle-now', 'late')
    expect(runs.interruptTurn('conv-settle-now')).toBe('interrupted')
    source.close()
    await waitFor(() => leftovers.length > 0)
    // The run ended on its own before a next turn: the follow-up path owns it.
    expect(leftovers).toEqual([['late']])
  })
})

describe('steer now while the agent waits on a question', () => {
  it('withdraws the open question so the steer is not stuck behind it', async () => {
    const source = controlledSource()
    const withdrawn: string[] = []
    const runs = new ConversationRuns({
      askUser: {
        withdrawConversation: (id) => {
          withdrawn.push(id)
          return 1
        },
      },
    })
    await runs.start({
      conversationId: 'conv-ask',
      messages: [],
      createStream: (_signal, _runId, _update, steer) => {
        steer.onInterrupt(() => true)
        return source.stream
      },
    })
    runs.enqueueSteer('conv-ask', 'never mind, use the other card')
    expect(runs.interruptTurn('conv-ask')).toBe('interrupted')
    expect(withdrawn).toEqual(['conv-ask'])
    source.close()
  })

  it('leaves the question alone when nothing was interrupted', async () => {
    const source = controlledSource()
    const withdrawn: string[] = []
    const runs = new ConversationRuns({
      askUser: {
        withdrawConversation: (id) => {
          withdrawn.push(id)
          return 0
        },
      },
    })
    await runs.start({
      conversationId: 'conv-ask-queued',
      messages: [],
      createStream: (_signal, _runId, _update, steer) => {
        steer.onInterrupt(() => false)
        return source.stream
      },
    })
    runs.enqueueSteer('conv-ask-queued', 'later')
    expect(runs.interruptTurn('conv-ask-queued')).toBe('queued')
    expect(withdrawn).toEqual([])
    source.close()
  })
})

async function startRun(conversationId: string) {
  const source = controlledSource()
  const runs = new ConversationRuns()
  await runs.start({
    conversationId,
    messages: [],
    createStream: () => source.stream,
  })
  return { runs, source }
}

function controlledSource() {
  let controller!: ReadableStreamDefaultController<UIMessageChunk>
  const stream = new ReadableStream<UIMessageChunk>({
    start(nextController) {
      controller = nextController
    },
  })
  return { stream, close: () => controller.close() }
}

async function flush(): Promise<void> {
  for (let index = 0; index < 5; index += 1) await Promise.resolve()
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (condition()) return
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  throw new Error('condition was not met')
}
