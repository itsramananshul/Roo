/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import type { UIMessage, UIMessageChunk } from 'ai'
import { endsWithAssistantReply, isAnswer } from '../../../src/agent/steering'
import {
  ConversationRunAlreadyActiveError,
  ConversationRuns,
  withNotices,
} from '../../../src/api/services/conversation-runs'

const firstChunk: UIMessageChunk = { type: 'text-start', id: 'answer' }
const secondChunk: UIMessageChunk = {
  type: 'text-delta',
  id: 'answer',
  delta: 'hello',
}

describe('ConversationRuns', () => {
  it('publishes one canonical run to streams and panel assignments', async () => {
    const source = controlledSource()
    const runs = new ConversationRuns()
    const panels = runs.subscribePanelAssignments().getReader()
    expect((await panels.read()).value).toEqual({ assignments: [] })

    const started = await runs.start({
      conversationId: 'conversation-1',
      messages: [],
      panelTabIds: [10, 11],
      createStream: () => source.stream,
    })

    expect((await panels.read()).value).toEqual({
      assignments: [
        {
          tabId: 10,
          conversationId: 'conversation-1',
          runId: started.runId,
          status: 'running',
        },
        {
          tabId: 11,
          conversationId: 'conversation-1',
          runId: started.runId,
          status: 'running',
        },
      ],
      runningConversations: [
        { conversationId: 'conversation-1', runId: started.runId },
      ],
    })

    const pinnedRun = runs.activeRun('conversation-1')
    expect(pinnedRun?.associateTabs([12])).toBe(true)
    expect(
      (await panels.read()).value?.assignments.map((tab) => tab.tabId),
    ).toEqual([10, 11, 12])

    const streamed = collect(runs.subscribe('conversation-1'))
    source.write(firstChunk)
    source.close()
    expect(await streamed).toEqual([firstChunk])
    expect((await panels.read()).value?.assignments).toEqual([
      expect.objectContaining({ tabId: 10, status: 'completed' }),
      expect.objectContaining({ tabId: 11, status: 'completed' }),
      expect.objectContaining({ tabId: 12, status: 'completed' }),
    ])

    // A request pins the record that authorized it. Late effects from that
    // record must not attach a tab to a later turn.
    const next = controlledSource()
    await runs.start({
      conversationId: 'conversation-1',
      messages: [],
      panelTabIds: [10],
      createStream: () => next.stream,
    })
    expect(pinnedRun?.associateTabs([13])).toBe(false)
    await runs.stop('conversation-1')
    await panels.cancel()
  })

  it('moves a replaced tab routing and working glow to the new tab id', async () => {
    const source = controlledSource()
    const runs = new ConversationRuns()
    const panels = runs.subscribePanelAssignments().getReader()
    expect((await panels.read()).value).toEqual({ assignments: [] })
    const started = await runs.start({
      conversationId: 'conversation-1',
      messages: [],
      panelTabIds: [10],
      createStream: () => source.stream,
    })
    expect((await panels.read()).value).toMatchObject({
      assignments: [{ tabId: 10, runId: started.runId }],
    })
    expect(runs.activeRun('conversation-1')?.markWorkingTabs([10])).toBe(true)
    expect((await panels.read()).value?.workingTabs).toEqual([
      { tabId: 10, conversationId: 'conversation-1', runId: started.runId },
    ])
    runs.replacePanelTab(10, 20)
    expect((await panels.read()).value).toMatchObject({
      assignments: [
        {
          tabId: 20,
          conversationId: 'conversation-1',
          runId: started.runId,
          status: 'running',
        },
      ],
      workingTabs: [
        { tabId: 20, conversationId: 'conversation-1', runId: started.runId },
      ],
    })
    expect(runs.panelTabsOf('conversation-1')).toEqual([20])
    await runs.stop('conversation-1')
    await panels.cancel()
  })

  it('announces deleted conversations to every panel stream, heartbeats too', async () => {
    const runs = new ConversationRuns({ panelAssignmentsHeartbeatMs: 10 })
    const open = [1, 2].map(() => runs.subscribePanelAssignments().getReader())
    const next = () =>
      Promise.all(open.map(async (panels) => (await panels.read()).value))
    expect(await next()).toEqual([{ assignments: [] }, { assignments: [] }])
    runs.announceConversationDeleted('gone-1')
    const announced = { assignments: [], deletedConversations: ['gone-1'] }
    expect(await next()).toEqual([announced, announced])
    // A heartbeat carries the deletion again, so a missed event is repaired.
    expect(await next()).toEqual([announced, announced])
    runs.announceConversationDeleted('gone-2')
    const both = {
      assignments: [],
      deletedConversations: ['gone-1', 'gone-2'],
    }
    expect(await next()).toEqual([both, both])
    await Promise.all(open.map((panels) => panels.cancel()))
  })

  it('tells every open profile that a scheduled run has changed', async () => {
    const runs = new ConversationRuns()
    const open = [1, 2].map(() => runs.subscribePanelAssignments().getReader())
    const next = () =>
      Promise.all(open.map(async (panels) => (await panels.read()).value))
    expect(await next()).toEqual([{ assignments: [] }, { assignments: [] }])
    for (const scheduleRevision of [1, 2]) {
      runs.announceScheduleChange()
      const changed = { assignments: [], scheduleRevision }
      expect(await next()).toEqual([changed, changed])
    }
    await Promise.all(open.map((panels) => panels.cancel()))
  })

  it('announces a run without panel tabs, and its end, to panel streams', async () => {
    // A phone message carries no browser context, so its run has no panel
    // tab. Views showing the conversation still learn it started and ended
    // from the panel stream, with no poll.
    const source = controlledSource()
    const runs = new ConversationRuns()
    const panels = runs.subscribePanelAssignments().getReader()
    expect((await panels.read()).value).toEqual({ assignments: [] })

    const started = await runs.start({
      conversationId: 'from-phone',
      messages: [],
      createStream: () => source.stream,
    })
    expect((await panels.read()).value).toEqual({
      assignments: [],
      runningConversations: [
        { conversationId: 'from-phone', runId: started.runId },
      ],
    })
    source.close()
    expect((await panels.read()).value).toEqual({ assignments: [] })

    // A scheduled run takes no tab, but its conversation still runs.
    const hidden = controlledSource()
    const scheduled = await runs.start({
      conversationId: 'scheduled',
      messages: [],
      panelsVisible: false,
      createStream: () => hidden.stream,
    })
    expect((await panels.read()).value).toEqual({
      assignments: [],
      runningConversations: [
        { conversationId: 'scheduled', runId: scheduled.runId },
      ],
    })
    await runs.stop('scheduled')
    expect((await panels.read()).value).toEqual({ assignments: [] })
    await panels.cancel()
  })

  it('keeps tab bindings across turns and never auto-opens a panel', async () => {
    const runs = new ConversationRuns()
    const first = controlledSource()
    await runs.start({
      conversationId: 'old',
      messages: [],
      panelTabIds: [10],
      createStream: () => first.stream,
    })
    const run = runs.activeRun('old')
    if (!run) throw new Error('Expected active run')
    run.associateTabs([11, 12])
    const initial = (await currentPanelAssignments(runs)).assignments
    // Routing only: the panel is opened on demand, so a tab the agent visits
    // never asks the extension to open one.
    expect(initial.map((assignment) => assignment.autoOpenId)).toEqual([
      undefined,
      undefined,
      undefined,
    ])
    first.close()
    await collect(runs.subscribe('old'))
    expect(
      (await currentPanelAssignments(runs)).assignments.map((a) => a.tabId),
    ).toEqual([10, 11, 12])
    const second = controlledSource()
    await runs.start({
      conversationId: 'old',
      messages: [],
      panelTabIds: [10],
      createStream: () => second.stream,
    })
    expect(
      (await currentPanelAssignments(runs)).assignments.map(
        (assignment) => assignment.autoOpenId,
      ),
    ).toEqual([undefined, undefined, undefined])
    expect(() => {
      runs.subscribe('old', run.runId)
    }).toThrow('Conversation run not found')
    await runs.start({
      conversationId: 'new',
      messages: [],
      panelTabIds: [12],
      createStream: () => new ReadableStream(),
    })
    await runs.delete('old')
    expect((await currentPanelAssignments(runs)).assignments).toEqual([
      expect.objectContaining({ tabId: 12, conversationId: 'new' }),
    ])
    runs.removePanelTab(12)
    expect((await currentPanelAssignments(runs)).assignments).toEqual([])
    await runs.stop('new')
  })

  it('retires mappings immediately while provider preparation is still unwinding', async () => {
    let release!: (stream: ReadableStream<UIMessageChunk>) => void
    const runs = new ConversationRuns()
    const starting = runs.start({
      conversationId: 'retiring',
      messages: [],
      panelTabIds: [4],
      createStream: () =>
        new Promise((resolve) => {
          release = resolve
        }),
    })
    const run = runs.activeRun('retiring')
    if (!run) throw new Error('Expected active run')
    const retiring = runs.delete('retiring')
    expect((await currentPanelAssignments(runs)).assignments).toEqual([])
    expect(run.associateTabs([5])).toBe(false)
    release(new ReadableStream())
    await starting
    await retiring
  })

  it('reports running conversations for list badges', async () => {
    const first = controlledSource()
    const second = controlledSource()
    const runs = new ConversationRuns()
    await runs.start({
      conversationId: 'a',
      messages: [],
      createStream: () => first.stream,
    })
    await runs.start({
      conversationId: 'b',
      messages: [],
      createStream: () => second.stream,
    })
    expect(runs.runningConversationIds().sort()).toEqual(['a', 'b'])

    first.close()
    await collect(runs.subscribe('a'))
    expect(runs.runningConversationIds()).toEqual(['b'])

    second.close()
    await collect(runs.subscribe('b'))
    expect(runs.runningConversationIds()).toEqual([])
  })

  it('periodically repeats current panel assignments for client healing', async () => {
    const source = controlledSource()
    const runs = new ConversationRuns({ panelAssignmentsHeartbeatMs: 20 })
    const panels = runs.subscribePanelAssignments().getReader()
    expect((await panels.read()).value).toEqual({ assignments: [] })

    const started = await runs.start({
      conversationId: 'conversation-heartbeat',
      messages: [],
      panelTabIds: [14],
      createStream: () => source.stream,
    })
    const changed = (await panels.read()).value
    const heartbeat = (await panels.read()).value

    expect(changed).toEqual({
      assignments: [
        {
          tabId: 14,
          conversationId: 'conversation-heartbeat',
          runId: started.runId,
          status: 'running',
        },
      ],
      runningConversations: [
        { conversationId: 'conversation-heartbeat', runId: started.runId },
      ],
    })
    expect(heartbeat).toEqual(changed)

    await panels.cancel()
    await runs.stop('conversation-heartbeat')
  })

  it('keeps replay, multicast, explicit cancellation, and preparation races server-owned', async () => {
    let provideStream!: (stream: ReadableStream<UIMessageChunk>) => void
    const prepared = new Promise<ReadableStream<UIMessageChunk>>((resolve) => {
      provideStream = resolve
    })
    const runs = new ConversationRuns()
    const starting = runs.start({
      conversationId: 'conversation-2',
      messages: [],
      createStream: () => prepared,
    })

    expect(await runs.stop('conversation-2')).toBe(true)
    // Stopped during setup: the run is over at once, so a setup that never
    // returns cannot block the conversation. A new turn may start while the
    // old setup unwinds; that setup's late stream is then cancelled.
    expect(runs.getSnapshot('conversation-2')?.status).toBe('aborted')
    await runs.start({
      conversationId: 'conversation-2',
      messages: [],
      createStream: () => new ReadableStream<UIMessageChunk>(),
    })
    await runs.stop('conversation-2')

    provideStream(new ReadableStream<UIMessageChunk>())
    await starting
    expect(runs.getSnapshot('conversation-2')?.status).toBe('aborted')

    const source = controlledSource()
    await runs.start({
      conversationId: 'conversation-2',
      messages: [],
      createStream: () => source.stream,
    })
    const first = collect(runs.subscribe('conversation-2'))
    source.write(firstChunk)
    await eventually(() =>
      expect(runs.getSnapshot('conversation-2')?.chunkCount).toBe(1),
    )
    const late = collect(runs.subscribe('conversation-2'))
    source.write(secondChunk)
    source.close()

    expect(await first).toEqual([firstChunk, secondChunk])
    expect(await late).toEqual([firstChunk, secondChunk])
  })

  it('does not let a subscriber disconnect cancel execution', async () => {
    const source = controlledSource()
    const runs = new ConversationRuns()
    await runs.start({
      conversationId: 'conversation-3',
      messages: [],
      createStream: () => source.stream,
    })

    const abandoned = runs.subscribe('conversation-3').getReader()
    const remaining = collect(runs.subscribe('conversation-3'))
    await abandoned.cancel('panel closed')
    source.write(secondChunk)
    source.close()

    expect(source.cancelReasons).toEqual([])
    expect(await remaining).toEqual([secondChunk])
    expect(runs.getSnapshot('conversation-3')?.status).toBe('completed')
  })

  it('marks an AI SDK error chunk as a failed run and panel assignment', async () => {
    const source = controlledSource()
    const runs = new ConversationRuns()
    const panels = runs.subscribePanelAssignments().getReader()
    await panels.read()
    await runs.start({
      conversationId: 'conversation-error',
      messages: [],
      panelTabIds: [7],
      createStream: () => source.stream,
    })
    await panels.read()

    source.write({ type: 'error', errorText: 'provider unavailable' })
    source.close()

    expect((await panels.read()).value?.assignments[0]?.status).toBe('failed')
    expect(runs.getSnapshot('conversation-error')?.status).toBe('failed')
    await panels.cancel()
  })

  it('waits for preparation cleanup before deletion and blocks replacement', async () => {
    let provideStream!: (stream: ReadableStream<UIMessageChunk>) => void
    const prepared = new Promise<ReadableStream<UIMessageChunk>>((resolve) => {
      provideStream = resolve
    })
    const runs = new ConversationRuns()
    const starting = runs.start({
      conversationId: 'conversation-deleting',
      messages: [],
      createStream: () => prepared,
    })
    let settled = false
    const deleting = runs.delete('conversation-deleting').then((value) => {
      settled = true
      return value
    })
    await Promise.resolve()

    expect(settled).toBe(false)
    await expect(
      runs.start({
        conversationId: 'conversation-deleting',
        messages: [],
        createStream: () => new ReadableStream<UIMessageChunk>(),
      }),
    ).rejects.toBeInstanceOf(ConversationRunAlreadyActiveError)

    provideStream(new ReadableStream<UIMessageChunk>())
    await starting
    expect(await deleting).toBe(true)
    expect(runs.getSnapshot('conversation-deleting')).toBeUndefined()
  })

  it('wakes retained panels without reclaiming tabs owned by another conversation', async () => {
    const runs = new ConversationRuns()
    const first = controlledSource()
    await runs.start({
      conversationId: 'older',
      messages: [],
      panelTabIds: [20],
      createStream: () => first.stream,
    })
    runs.activeRun('older')?.associateTabs([21])
    first.close()
    await eventually(() =>
      expect(runs.getSnapshot('older')?.status).toBe('completed'),
    )

    const newer = controlledSource()
    await runs.start({
      conversationId: 'newer',
      messages: [],
      panelTabIds: [21],
      createStream: () => newer.stream,
    })
    const second = controlledSource()
    await runs.start({
      conversationId: 'older',
      messages: [],
      panelTabIds: [20],
      createStream: () => second.stream,
    })

    const assignments = await currentPanelAssignments(runs)
    expect(assignments.assignments).toEqual([
      expect.objectContaining({ tabId: 20, conversationId: 'older' }),
      expect.objectContaining({ tabId: 21, conversationId: 'newer' }),
    ])
    await runs.stop('newer')
    await runs.stop('older')
  })

  it('publishes only the tabs the live run works in, and drops them when it ends', async () => {
    const runs = new ConversationRuns()
    const first = controlledSource()
    const started = await runs.start({
      conversationId: 'glow',
      messages: [],
      panelTabIds: [10],
      createStream: () => first.stream,
    })
    // The tab the message came from is routed, but nothing glows yet.
    expect((await currentPanelAssignments(runs)).workingTabs).toBeUndefined()

    const run = runs.activeRun('glow')
    if (!run) throw new Error('Expected active run')
    // Working in an unrelated user tab lights it without rerouting its panel.
    expect(run.markWorkingTabs([12, 12])).toBe(true)
    const working = await currentPanelAssignments(runs)
    expect(working.workingTabs).toEqual([
      { tabId: 12, conversationId: 'glow', runId: started.runId },
    ])
    expect(working.assignments.map((a) => a.tabId)).toEqual([10])

    first.close()
    await collect(runs.subscribe('glow'))
    expect((await currentPanelAssignments(runs)).workingTabs).toBeUndefined()
    expect(run.markWorkingTabs([13])).toBe(false)

    // The next turn starts with no lit tabs, even though tab 12 was worked in
    // before.
    const second = controlledSource()
    await runs.start({
      conversationId: 'glow',
      messages: [],
      createStream: () => second.stream,
    })
    expect((await currentPanelAssignments(runs)).workingTabs).toBeUndefined()
    runs.activeRun('glow')?.markWorkingTabs([14])
    runs.removePanelTab(14)
    expect((await currentPanelAssignments(runs)).workingTabs).toBeUndefined()
    await runs.stop('glow')
  })

  it('ends a run stopped while its turn is still being set up', async () => {
    const runs = new ConversationRuns()
    let release!: (stream: ReadableStream<UIMessageChunk>) => void
    let cancelled = false
    const starting = runs.start({
      conversationId: 'setup-stop',
      messages: [],
      createStream: () =>
        new Promise((resolve) => {
          release = resolve
        }),
    })
    await Promise.resolve()

    expect(await runs.stop('setup-stop')).toBe(true)
    expect(runs.getSnapshot('setup-stop')?.status).toBe('aborted')
    expect(runs.runningConversationIds()).toEqual([])
    expect((await runs.getPreparedSnapshot('setup-stop'))?.status).toBe(
      'aborted',
    )

    // Setup finishing later is cancelled, not run.
    release(
      new ReadableStream<UIMessageChunk>({
        cancel() {
          cancelled = true
        },
      }),
    )
    await starting
    expect(cancelled).toBe(true)
    expect(runs.getSnapshot('setup-stop')?.status).toBe('aborted')
  })

  it('keeps scheduled runs out of panel state', async () => {
    const source = controlledSource()
    const runs = new ConversationRuns()
    const started = await runs.start({
      conversationId: 'scheduled',
      messages: [],
      panelTabIds: [30],
      panelsVisible: false,
      createStream: () => source.stream,
    })

    expect(runs.activeRun('scheduled')?.associateTabs([31])).toBe(false)
    expect(runs.activeRun('scheduled')?.markWorkingTabs([31])).toBe(false)
    // No tab and no glow; only the running badge of its conversation.
    expect(await currentPanelAssignments(runs)).toEqual({
      assignments: [],
      runningConversations: [
        { conversationId: 'scheduled', runId: started.runId },
      ],
    })
    await runs.stop('scheduled')
  })

  it('holds panel hydration until preparation publishes canonical messages', async () => {
    let releasePreparation!: () => void
    const preparation = new Promise<void>((resolve) => {
      releasePreparation = resolve
    })
    const runs = new ConversationRuns()
    const starting = runs.start({
      conversationId: 'hydrating',
      messages: [],
      panelTabIds: [32],
      createStream: async (_signal, _runId, updateMessages) => {
        await preparation
        updateMessages([{ id: 'canonical-user', role: 'user', parts: [] }])
        return new ReadableStream<UIMessageChunk>()
      },
    })
    let settled = false
    const hydrating = runs.getPreparedSnapshot('hydrating').then((snapshot) => {
      settled = true
      return snapshot
    })
    await Promise.resolve()
    expect(settled).toBe(false)

    releasePreparation()
    await starting
    expect((await hydrating)?.messages[0]?.id).toBe('canonical-user')
    await runs.stop('hydrating')
  })

  it('rejects stale message updates from a replaced run', async () => {
    const first = controlledSource()
    const runs = new ConversationRuns()
    const firstRun = await runs.start({
      conversationId: 'conversation-messages',
      messages: [],
      createStream: () => first.stream,
    })
    first.close()
    await eventually(() =>
      expect(runs.getSnapshot('conversation-messages')?.status).toBe(
        'completed',
      ),
    )
    const second = controlledSource()
    const secondRun = await runs.start({
      conversationId: 'conversation-messages',
      messages: [],
      createStream: () => second.stream,
    })

    expect(
      runs.updateMessages('conversation-messages', firstRun.runId, [
        { id: 'stale', role: 'assistant', parts: [] },
      ]),
    ).toBe(false)
    expect(
      runs.updateMessages('conversation-messages', secondRun.runId, [
        { id: 'current', role: 'user', parts: [] },
      ]),
    ).toBe(true)
    expect(runs.getSnapshot('conversation-messages')?.messages[0]?.id).toBe(
      'current',
    )
    await runs.stop('conversation-messages')
  })

  it('keeps a mid-run message queued when no consumer takes it', async () => {
    // Neither chat path registers a consumer: acpx cannot inject into a live
    // turn, so the message waits on the run, still editable, until the next
    // turn (or model step) takes it.
    const source = controlledSource()
    const runs = new ConversationRuns()

    await runs.start({
      conversationId: 'conversation-steer',
      messages: [],
      createStream: () => source.stream,
    })

    expect(runs.steer('conversation-steer', 'also open the second tab')).toBe(
      true,
    )
    expect(runs.listSteers('conversation-steer')).toEqual([
      expect.objectContaining({
        text: 'also open the second tab',
        state: 'queued',
      }),
    ])
    expect(runs.takeSteers('conversation-steer')).toEqual([
      'also open the second tab',
    ])

    source.close()
    await runs.getPreparedSnapshot('conversation-steer')
  })

  it('hands a stopped run its never-delivered messages with their ids', async () => {
    const source = controlledSource()
    const runs = new ConversationRuns()
    const settled: { status: string; leftovers: string[]; ids: string[] }[] = []

    await runs.start({
      conversationId: 'conversation-stopped',
      messages: [],
      createStream: () => source.stream,
      onSettled: (status, leftovers, entries) => {
        settled.push({ status, leftovers, ids: entries.map((e) => e.id) })
      },
    })

    const steer = runs.enqueueSteer('conversation-stopped', 'and the footer')
    if (!steer) throw new Error('steer was not queued')
    await runs.stop('conversation-stopped')

    expect(settled).toEqual([
      { status: 'aborted', leftovers: ['and the footer'], ids: [steer.id] },
    ])
    // Not reported as delivered: the agent never saw it.
    expect(runs.cancelSteer('conversation-stopped', steer.id)).toEqual({
      ok: false,
      reason: 'not_found',
    })
  })

  it('queues mid-run messages for the model path to take at its next step', async () => {
    const source = controlledSource()
    const runs = new ConversationRuns()

    await runs.start({
      conversationId: 'conversation-queue',
      messages: [],
      createStream: () => source.stream,
    })

    runs.steer('conversation-queue', 'and rename it')
    runs.steer('conversation-queue', 'then save')
    expect(runs.takeSteers('conversation-queue')).toEqual([
      'and rename it',
      'then save',
    ])
    expect(runs.takeSteers('conversation-queue')).toEqual([])
    expect(runs.steer('conversation-queue', '   ')).toBe(false)

    source.close()
    await runs.getPreparedSnapshot('conversation-queue')
  })

  it('refuses to steer when nothing is running', () => {
    const runs = new ConversationRuns()
    expect(runs.steer('conversation-idle', 'hello')).toBe(false)
    expect(runs.takeSteers('conversation-idle')).toEqual([])
  })

  it('drops finished run payloads and removes idle runs after their retention', async () => {
    const source = controlledSource()
    const runs = new ConversationRuns({
      completedPayloadRetentionMs: 20,
      finishedRunRetentionMs: 60,
    })
    await runs.start({
      conversationId: 'finished-idle',
      messages: [
        {
          id: 'user-1',
          role: 'user',
          parts: [{ type: 'text', text: 'x'.repeat(1000) }],
        },
      ],
      panelTabIds: [9],
      createStream: () => source.stream,
    })
    const streamed = collect(runs.subscribe('finished-idle'))
    source.write({
      type: 'finish',
      finishReason: 'stop',
    })
    source.close()
    await streamed

    expect(runs.getSnapshot('finished-idle')?.status).toBe('completed')
    expect(runs.completedChunks('finished-idle')).toHaveLength(1)
    expect(runs.completedAnswer('finished-idle')).toEqual({
      result: '',
      finalResult: '',
      executionLog: '',
    })
    expect((await currentPanelAssignments(runs)).assignments).toHaveLength(1)

    await Bun.sleep(40)
    expect(runs.getSnapshot('finished-idle')?.status).toBe('completed')
    expect(runs.getSnapshot('finished-idle')?.messages).toEqual([])
    expect(runs.completedChunks('finished-idle')).toEqual([])
    expect((await currentPanelAssignments(runs)).assignments).toEqual([])

    await Bun.sleep(80)
    expect(runs.getSnapshot('finished-idle')).toBeUndefined()
    expect((await currentPanelAssignments(runs)).assignments).toEqual([])
  })

  it('hands undelivered instructions to the next turn when a run settles', async () => {
    const source = controlledSource()
    const runs = new ConversationRuns()
    const settled: { status: string; leftovers: string[] }[] = []

    await runs.start({
      conversationId: 'conversation-chain',
      messages: [],
      createStream: () => source.stream,
      onSettled: (status, leftovers) => {
        settled.push({ status, leftovers })
      },
    })

    runs.steer('conversation-chain', 'keep going with the footer')
    source.close()

    await eventually(() => {
      expect(settled).toEqual([
        { status: 'completed', leftovers: ['keep going with the footer'] },
      ])
    })
  })
})

describe('messages from Roo itself', () => {
  it('reach every reader of the running reply, once', async () => {
    const source = controlledSource()
    const runs = new ConversationRuns()
    await runs.start({
      conversationId: 'c',
      messages: [],
      createStream: () => source.stream,
    })
    const run = runs.activeRun('c')
    const early = collect(runs.subscribe('c'))
    source.write({
      type: 'tool-input-available',
      toolCallId: 'call-1',
      toolName: 'act',
      input: {},
    })
    await eventually(async () => {
      expect(runs.takeNotices('c')).toEqual([])
    })
    await Bun.sleep(10)
    expect(run?.tellUser('Be careful')).toBe(true)
    const late = collect(runs.subscribe('c'))
    expect(runs.takeNotices('c')).toEqual([
      { text: '\n\nBe careful\n\n', afterToolCallId: 'call-1' },
    ])
    expect(runs.takeNotices('c')).toEqual([])
    source.close()

    for (const chunks of [await early, await late]) {
      expect(chunks.map((chunk) => chunk.type)).toEqual([
        'tool-input-available',
        'text-start',
        'text-delta',
        'text-end',
      ])
      expect(chunks[2]).toMatchObject({ delta: '\n\nBe careful\n\n' })
    }
    expect(run?.tellUser('Too late')).toBe(false)
  })

  it('are saved after the step they came up in', () => {
    const call = (toolCallId: string) => ({
      type: 'dynamic-tool' as const,
      toolName: 'act',
      toolCallId,
      state: 'output-available' as const,
      input: {},
      output: {},
    })
    const text = (value: string) => ({
      type: 'text' as const,
      text: value,
      state: 'done' as const,
    })
    const step = { type: 'step-start' as const }
    const messages: UIMessage[] = [
      { id: 'u', role: 'user', parts: [text('get it')] },
      {
        id: 'a',
        role: 'assistant',
        parts: [step, call('1'), call('2'), step, text('Done')],
      },
    ]
    const saved = withNotices(messages, [
      { text: 'Be careful', afterToolCallId: '1' },
    ])
    expect(saved[1].parts).toEqual([
      step,
      call('1'),
      call('2'),
      step,
      text('Be careful'),
      text('Done'),
    ])
    expect(messages[1].parts).toHaveLength(5)
    expect(
      withNotices(messages, [{ text: 'Be careful' }])[1].parts.at(-1),
    ).toEqual(text('Be careful'))
    expect(withNotices(messages, [])).toBe(messages)
  })

  it('stay in the chat without a reply, and are none themselves', () => {
    const asked: UIMessage = {
      id: 'u',
      role: 'user',
      parts: [{ type: 'text', text: 'get it' }],
    }
    const answered = (...parts: UIMessage['parts']): UIMessage[] => [
      asked,
      { id: 'a', role: 'assistant', metadata: { replyCutOff: true }, parts },
    ]
    const notices = [{ text: 'Be careful' }]
    const said = { type: 'text' as const, text: 'Done' }
    for (const messages of [
      [asked],
      answered({ type: 'step-start' }),
      answered({ type: 'reasoning', text: 'Let me see' }),
    ]) {
      const saved = withNotices(messages, notices)
      expect(saved).toHaveLength(2)
      expect(JSON.stringify(saved[1].parts)).toContain('Be careful')
      expect(saved[1].metadata).toMatchObject({ rooNotice: true })
      expect(isAnswer(saved[1])).toBe(false)
      expect(endsWithAssistantReply(saved)).toBe(false)
    }
    const saved = withNotices(answered(said), notices)
    expect(saved[1].metadata).toEqual({ replyCutOff: true })
    expect(isAnswer(saved[1])).toBe(true)
    expect(withNotices([], notices)).toEqual([])
  })
})

function controlledSource() {
  let controller!: ReadableStreamDefaultController<UIMessageChunk>
  const cancelReasons: unknown[] = []
  const stream = new ReadableStream<UIMessageChunk>({
    start(nextController) {
      controller = nextController
    },
    cancel(reason) {
      cancelReasons.push(reason)
    },
  })
  return {
    stream,
    cancelReasons,
    write: (chunk: UIMessageChunk) => controller.enqueue(chunk),
    close: () => controller.close(),
  }
}

async function currentPanelAssignments(runs: ConversationRuns) {
  const reader = runs.subscribePanelAssignments().getReader()
  const assignments = (await reader.read()).value ?? { assignments: [] }
  await reader.cancel()
  return assignments
}

async function collect(
  stream: ReadableStream<UIMessageChunk>,
): Promise<UIMessageChunk[]> {
  const chunks: UIMessageChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

async function eventually(assertion: () => void): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      assertion()
      return
    } catch {
      await Promise.resolve()
    }
  }
  assertion()
}
