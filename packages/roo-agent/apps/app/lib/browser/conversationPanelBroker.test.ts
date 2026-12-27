import { describe, expect, it, mock } from 'bun:test'
import type { ConversationPanelAssignments } from '@roo/shared/schemas/conversation-panels'
import {
  ConversationPanelBroker,
  type ConversationPanelBrokerDeps,
  type ConversationPanelBrokerErrorContext,
} from './conversationPanelBroker'
import type {
  ConversationGlowTabs,
  ConversationPanelViews,
} from './conversationPanelStorage'

describe('ConversationPanelBroker', () => {
  it('opens each newly created tab and retains its conversation mapping', async () => {
    const fixture = createFixture()

    await fixture.broker.reconcile(
      working(
        assignments([
          assignment(10, 'conversation-1', 'run-1', 'running'),
          assignment(11, 'conversation-1', 'run-1', 'running'),
        ]),
        [10, 11],
      ),
    )

    expect(fixture.opened).toEqual([
      { tabId: 10, windowId: 1 },
      { tabId: 11, windowId: 1 },
    ])
    expect(fixture.views['10']).toMatchObject({
      conversationId: 'conversation-1',
      runId: 'run-1',
      status: 'running',
    })
    expect(fixture.glow).toEqual([
      { tabId: 10, isActive: true, conversationId: 'conversation-1' },
      { tabId: 11, isActive: true, conversationId: 'conversation-1' },
    ])
  })

  it('never opens a source/context assignment without a creation event', async () => {
    const fixture = createFixture()
    await fixture.broker.reconcile(
      assignments([
        {
          tabId: 10,
          conversationId: 'manual',
          runId: 'run',
          status: 'running',
        },
      ]),
    )
    expect(fixture.views['10']?.conversationId).toBe('manual')
    expect(fixture.opened).toEqual([])
  })

  it('keeps a close across worker restarts, completion, and subsequent turns', async () => {
    const fixture = createFixture()
    await fixture.broker.reconcile(
      assignments([assignment(10, 'chat', 'r1', 'running')]),
    )
    const restarted = fixture.restart()
    await restarted.reconcile(
      assignments([assignment(10, 'chat', 'r1', 'running')]),
    )
    await restarted.reconcile(
      assignments([assignment(10, 'chat', 'r1', 'completed')]),
    )
    await restarted.reconcile(
      assignments([assignment(10, 'chat', 'r2', 'running')]),
    )
    expect(fixture.opened).toHaveLength(1)
    expect(fixture.views['10']?.runId).toBe('r2')
  })

  it('preserves other tabs and open receipts when tab removal wakes a cold worker', async () => {
    const retained = {
      ...assignment(10, 'chat', 'r1', 'running'),
      autoOpenAttempted: 'created-10',
    }
    const removed = {
      ...assignment(11, 'chat', 'r1', 'running'),
      autoOpenAttempted: 'created-11',
    }
    const fixture = createFixture({
      readViews: async () => ({ '10': retained, '11': removed }),
    })
    await fixture.broker.removeTab(11)
    expect(fixture.views['11']).toBeUndefined()
    expect(fixture.views['10']).toEqual(retained)
    await fixture.broker.reconcile(assignments([retained]))
    expect(fixture.opened).toEqual([])
  })

  it('does not let an older run overwrite a tab claimed by a newer run', async () => {
    const fixture = createFixture()
    await fixture.broker.reconcile(
      working(
        assignments([assignment(20, 'older', 'old-run', 'running')]),
        [20],
      ),
    )
    const newer = working(
      assignments([assignment(20, 'newer', 'new-run', 'running')]),
      [20],
    )
    await fixture.broker.reconcile(newer)

    // A stale run finishing cannot appear in the server's canonical mapping.
    await fixture.broker.reconcile(newer)

    expect(fixture.views['20']).toMatchObject({
      conversationId: 'newer',
      runId: 'new-run',
      status: 'running',
    })
    expect(fixture.glow.at(-1)).toMatchObject({
      conversationId: 'newer',
      isActive: true,
    })
  })

  it('treats reconnect assignments as authoritative', async () => {
    const fixture = createFixture()
    await fixture.broker.reconcile(
      working(
        assignments([assignment(99, 'stale', 'stale-run', 'running')]),
        [99],
      ),
    )
    fixture.opened.length = 0
    fixture.glow.length = 0

    await fixture.broker.reconcile(
      assignments([
        assignment(30, 'active', 'active-run', 'running'),
        assignment(31, 'done', 'done-run', 'completed'),
      ]),
    )

    expect(fixture.views['99']).toBeUndefined()
    expect(fixture.opened).toEqual([{ tabId: 30, windowId: 1 }])
    expect(fixture.views['31']?.conversationId).toBe('done')
    expect(fixture.glow[0]).toEqual({
      tabId: 99,
      conversationId: 'stale',
      isActive: false,
    })
  })

  it('deactivates a finished run and shows first-run confetti once', async () => {
    const fixture = createFixture()
    await fixture.broker.reconcile(
      working(
        assignments([
          assignment(40, 'conversation-4', 'run-4', 'running'),
          assignment(41, 'conversation-4', 'run-4', 'running'),
        ]),
        [40, 41],
      ),
    )

    await fixture.broker.reconcile(
      assignments([
        assignment(40, 'conversation-4', 'run-4', 'completed'),
        assignment(41, 'conversation-4', 'run-4', 'completed'),
      ]),
    )

    expect(fixture.glow.slice(-2)).toEqual([
      {
        tabId: 40,
        conversationId: 'conversation-4',
        isActive: false,
        showConfetti: true,
      },
      {
        tabId: 41,
        conversationId: 'conversation-4',
        isActive: false,
        showConfetti: false,
      },
    ])
    expect(fixture.markConfettiShown).toHaveBeenCalledTimes(1)
  })

  it('retries the complete handoff after a transient storage failure', async () => {
    const fixture = createFixture({
      writeViews: async (_views, call) => {
        if (call === 1) throw new Error('session storage not ready')
      },
    })
    const current = assignments([
      assignment(50, 'conversation-5', 'run-5', 'running'),
    ])

    await expect(fixture.broker.reconcile(current)).rejects.toThrow(
      'session storage not ready',
    )
    await fixture.broker.reconcile(current)

    expect(fixture.opened).toEqual([{ tabId: 50, windowId: 1 }])
    expect(fixture.views['50']).toMatchObject({ runId: 'run-5' })
  })

  it('retries initialization after a transient storage-read failure', async () => {
    const fixture = createFixture({
      readViews: async (call) => {
        if (call === 1) throw new Error('session storage not ready')
        return {}
      },
    })
    const current = assignments([
      assignment(55, 'conversation-5', 'run-5', 'running'),
    ])

    await expect(fixture.broker.reconcile(current)).rejects.toThrow(
      'session storage not ready',
    )
    await fixture.broker.reconcile(current)

    expect(fixture.opened).toEqual([{ tabId: 55, windowId: 1 }])
  })

  it("preserves a user's close across heartbeats without restarting glow", async () => {
    const fixture = createFixture()
    const current = working(
      assignments([assignment(60, 'conversation-6', 'run-6', 'running')]),
      [60],
    )

    await fixture.broker.reconcile(current)
    await fixture.broker.reconcile(current)

    expect(fixture.opened).toEqual([{ tabId: 60, windowId: 1 }])
    expect(fixture.glow).toEqual([
      { tabId: 60, isActive: true, conversationId: 'conversation-6' },
    ])
  })

  it('glows only the tabs the run works in, as it starts working in them', async () => {
    const fixture = createFixture()
    // Tab 10 sent the message, tab 11 is an older tab of the same chat, and
    // tab 12 is an unrelated user tab the agent reads.
    const routing = [
      assignment(10, 'chat', 'run', 'running'),
      assignment(11, 'chat', 'run', 'running'),
    ]

    await fixture.broker.reconcile(assignments(routing))
    expect(fixture.glow).toEqual([])

    await fixture.broker.reconcile(working(assignments(routing), [12]))
    expect(fixture.glow).toEqual([
      { tabId: 12, conversationId: 'chat', isActive: true },
    ])

    await fixture.broker.reconcile(working(assignments(routing), [10, 12]))
    expect(fixture.glow.slice(1)).toEqual([
      { tabId: 10, conversationId: 'chat', isActive: true },
    ])
  })

  it('switches every worked-in tab off when the run ends, including unrouted ones', async () => {
    const fixture = createFixture()
    await fixture.broker.reconcile(
      working(
        assignments([assignment(10, 'chat', 'run', 'running')]),
        [10, 12],
      ),
    )
    fixture.glow.length = 0

    await fixture.broker.reconcile(
      assignments([assignment(10, 'chat', 'run', 'aborted')]),
    )

    expect(fixture.glow).toEqual([
      { tabId: 10, conversationId: 'chat', isActive: false },
      { tabId: 12, conversationId: 'chat', isActive: false },
    ])
  })

  it('switches glow off after a worker restart that missed the run ending', async () => {
    const fixture = createFixture()
    await fixture.broker.reconcile(
      working(assignments([assignment(10, 'chat', 'run', 'running')]), [10]),
    )
    fixture.glow.length = 0

    await fixture
      .restart()
      .reconcile(assignments([assignment(10, 'chat', 'run', 'failed')]))

    expect(fixture.glow).toEqual([
      { tabId: 10, conversationId: 'chat', isActive: false },
    ])
  })

  it('switches off (and unmarks) a tab that leaves the working set mid-run', async () => {
    // The same message drives the glow and the favicon dot in the tab.
    const fixture = createFixture()
    const routing = assignments([assignment(10, 'chat', 'run', 'running')])
    await fixture.broker.reconcile(working(routing, [10, 12]))
    fixture.glow.length = 0

    await fixture.broker.reconcile(working(routing, [10]))

    expect(fixture.glow).toEqual([
      { tabId: 12, conversationId: 'chat', isActive: false },
    ])
  })

  it('relights a glowing tab after it reloads, and only that tab', async () => {
    const fixture = createFixture()
    await fixture.broker.reconcile(
      working(assignments([assignment(10, 'chat', 'run', 'running')]), [12]),
    )
    fixture.glow.length = 0

    await fixture.broker.refreshGlow(12)
    await fixture.broker.refreshGlow(10)

    expect(fixture.glow).toEqual([
      { tabId: 12, conversationId: 'chat', isActive: true },
    ])
  })

  it('repeats "off" to a recently switched-off tab when it loads again', async () => {
    const fixture = createFixture()
    const routing = assignments([assignment(10, 'chat', 'run', 'running')])
    await fixture.broker.reconcile(working(routing, [12]))
    await fixture.broker.reconcile(routing)
    fixture.glow.length = 0

    await fixture.broker.refreshGlow(12)
    await fixture.broker.refreshGlow(13)

    expect(fixture.glow).toEqual([
      { tabId: 12, conversationId: 'chat', isActive: false },
    ])
    expect(await fixture.broker.workingConversation(12)).toBeUndefined()
  })

  it('tells a page that loads after the push which conversation works in its tab', async () => {
    // A tab the agent opens is working before its first page commits, so
    // the push reaches no content script; the page must be able to ask.
    const fixture = createFixture()
    await fixture.broker.reconcile(
      working(assignments([assignment(10, 'chat', 'run', 'running')]), [12]),
    )

    expect(await fixture.broker.workingConversation(12)).toBe('chat')
    expect(await fixture.broker.workingConversation(10)).toBeUndefined()
    // A cold worker answers from the stored glow table.
    expect(await fixture.restart().workingConversation(12)).toBe('chat')

    await fixture.broker.reconcile(
      assignments([assignment(10, 'chat', 'run', 'completed')]),
    )
    expect(await fixture.broker.workingConversation(12)).toBeUndefined()
  })

  it('moves a replaced tab panel and glow to its new id', async () => {
    const fixture = createFixture()
    await fixture.broker.reconcile(
      working(assignments([assignment(10, 'chat', 'r1', 'running')]), [10]),
    )
    fixture.opened.length = 0

    await fixture.broker.replaceTab(20, 10)

    expect(fixture.fetchCalls).toEqual([
      {
        url: 'http://127.0.0.1:9000/chat/panels/replace',
        method: 'POST',
        body: JSON.stringify({ fromTabId: 10, toTabId: 20 }),
      },
    ])
    expect(fixture.views['10']).toBeUndefined()
    expect(fixture.views['20']).toMatchObject({
      tabId: 20,
      conversationId: 'chat',
      runId: 'r1',
      autoOpenAttempted: 'created-10',
    })
    expect(await fixture.broker.workingConversation(20)).toBe('chat')
    expect(await fixture.broker.workingConversation(10)).toBeUndefined()
    expect(fixture.opened).toEqual([])
  })

  it('passes deleted conversations to views, writing only when that changes', async () => {
    const fixture = createFixture()
    await fixture.broker.reconcile({ assignments: [] })
    await fixture.broker.reconcile({ assignments: [] })
    await fixture.broker.reconcile({
      assignments: [],
      deletedConversations: ['gone'],
    })
    await fixture.broker.reconcile({
      assignments: [],
      deletedConversations: ['gone'],
    })
    expect(fixture.deletedWrites).toEqual([['gone']])
  })

  it('tells views which conversations run, writing only when that changes', async () => {
    const fixture = createFixture()
    const phoneRun = { conversationId: 'from-phone', runId: 'r1' }
    // A phone run has no panel tab; it still reaches views.
    await fixture.broker.reconcile({
      assignments: [],
      runningConversations: [phoneRun],
    })
    // Heartbeats repeat the same set: no storage churn for idle views.
    await fixture.broker.reconcile({
      assignments: [],
      runningConversations: [phoneRun],
    })
    // A tab closing changes no run.
    await fixture.broker.removeTab(5)
    expect(fixture.runningWrites).toEqual([[phoneRun]])
    await fixture.broker.reconcile({ assignments: [] })
    expect(fixture.runningWrites).toEqual([[phoneRun], []])
  })

  it('reconnects a panel stream that went silent', async () => {
    let fetches = 0
    const broker = new ConversationPanelBroker({
      ...createFixture().deps,
      streamStallMs: 40,
      wait: async () => {},
      fetch: async (_url, init) => {
        fetches += 1
        // Connected, then nothing ever arrives (a half-open socket).
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            init.signal?.addEventListener('abort', () =>
              controller.error(init.signal?.reason),
            )
          },
        })
        return new Response(body)
      },
    })
    void broker.start()
    for (let i = 0; i < 100 && fetches < 3; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    broker.stop()
    expect(fetches).toBeGreaterThanOrEqual(3)
  })

  it('has the scheduled runs loaded again on each connection and change', async () => {
    const fixture = createFixture()
    // Two connections: the second is the server after a restart.
    const revisions = [
      [undefined, 1, 1, 2],
      [undefined, 1],
    ]
    let connection = 0
    const loadedAt: string[] = []
    let sent = ''
    const broker = new ConversationPanelBroker({
      ...fixture.deps,
      onScheduleChange: async () => {
        loadedAt.push(sent)
        // A page that cannot be told must not end the stream.
        if (loadedAt.length === 1) throw new Error('storage is gone')
      },
      fetch: async () => {
        const messages = revisions[connection++]
        const number = connection
        if (!messages) return new Promise<Response>(() => {})
        return new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              for (const [index, scheduleRevision] of messages.entries()) {
                sent = `${number}.${index}`
                controller.enqueue(
                  new TextEncoder().encode(
                    `data: ${JSON.stringify({ assignments: [], scheduleRevision })}\n\n`,
                  ),
                )
                await new Promise((resolve) => setTimeout(resolve, 20))
              }
              controller.close()
            },
          }),
        )
      },
    })
    void broker.start()
    for (let i = 0; i < 200 && loadedAt.length < 5; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    broker.stop()
    expect(loadedAt).toEqual(['1.0', '1.1', '1.3', '2.0', '2.1'])
  })

  it('does not replay an ambiguous open failure over later user actions', async () => {
    const fixture = createFixture({
      openPanel: async (_target, call) => {
        if (call === 1) throw new Error('side panel temporarily unavailable')
      },
    })
    const current = assignments([
      assignment(70, 'conversation-7', 'run-7', 'running'),
    ])

    await fixture.broker.reconcile(current)
    await fixture.broker.reconcile(current)

    expect(fixture.opened).toEqual([])
    expect(fixture.errors).toEqual([
      expect.objectContaining({
        context: { phase: 'open-panel', tabId: 70 },
      }),
    ])
  })
})

interface FixtureOptions {
  readViews?(call: number): Promise<ConversationPanelViews>
  writeViews?(views: ConversationPanelViews, call: number): Promise<void>
  openPanel?(
    target: { tabId: number; windowId: number },
    call: number,
  ): Promise<void>
}

function createFixture(options: FixtureOptions = {}) {
  const views: ConversationPanelViews = {}
  let storedGlow: ConversationGlowTabs = {}
  const runningWrites: Array<Array<{ conversationId: string; runId: string }>> =
    []
  const deletedWrites: string[][] = []
  const fetchCalls: Array<{
    url: string
    method?: string
    body?: BodyInit | null
  }> = []
  const opened: Array<{ tabId: number; windowId: number }> = []
  const glow: Array<{
    tabId: number
    conversationId: string
    isActive: boolean
    showConfetti?: boolean
  }> = []
  const errors: Array<{
    error: unknown
    context: ConversationPanelBrokerErrorContext
  }> = []
  const markConfettiShown = mock(async () => {})
  let readViewsCalls = 0
  let writeViewsCalls = 0
  let openPanelCalls = 0
  const deps: ConversationPanelBrokerDeps = {
    resolveServerUrl: async () => 'http://127.0.0.1:9000',
    fetch: async (url, init) => {
      fetchCalls.push({ url, method: init.method, body: init.body })
      return new Response()
    },
    getTab: async (tabId) => ({ id: tabId, windowId: 1 }),
    openPanel: async (target) => {
      openPanelCalls += 1
      await options.openPanel?.(target, openPanelCalls)
      opened.push(target)
    },
    readViews: async () => {
      readViewsCalls += 1
      return (await options.readViews?.(readViewsCalls)) ?? { ...views }
    },
    writeViews: async (next) => {
      writeViewsCalls += 1
      await options.writeViews?.(next, writeViewsCalls)
      for (const key of Object.keys(views)) delete views[key]
      Object.assign(views, next)
    },
    readGlow: async () => ({ ...storedGlow }),
    writeGlow: async (next) => {
      storedGlow = { ...next }
    },
    writeRunning: async (next) => {
      runningWrites.push(next)
    },
    writeDeleted: async (next) => {
      deletedWrites.push(next)
    },
    sendGlow: (tabId, message) => {
      glow.push({ tabId, ...message })
    },
    hasShownConfetti: async () => false,
    markConfettiShown,
    reportError: (error, context) => errors.push({ error, context }),
  }
  return {
    deps,
    broker: new ConversationPanelBroker(deps),
    restart: () => new ConversationPanelBroker(deps),
    errors,
    glow,
    markConfettiShown,
    deletedWrites,
    fetchCalls,
    opened,
    runningWrites,
    views,
  }
}

function assignment(
  tabId: number,
  conversationId: string,
  runId: string,
  status: 'running' | 'completed' | 'aborted' | 'failed',
) {
  return {
    tabId,
    conversationId,
    runId,
    status,
    autoOpenId: `created-${tabId}`,
  }
}

function assignments(
  values: ConversationPanelAssignments['assignments'],
): ConversationPanelAssignments {
  return { assignments: values }
}

/** Marks `tabIds` as tabs the assignments' running run is working in. */
function working(
  value: ConversationPanelAssignments,
  tabIds: number[],
): ConversationPanelAssignments {
  const running = value.assignments.find((entry) => entry.status === 'running')
  if (!running) throw new Error('working() needs a running assignment')
  return {
    ...value,
    workingTabs: tabIds.map((tabId) => ({
      tabId,
      conversationId: running.conversationId,
      runId: running.runId,
    })),
  }
}
