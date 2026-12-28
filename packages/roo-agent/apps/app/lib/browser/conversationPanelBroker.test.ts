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
      fetchStream: async (_url, init) => {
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
      fetchStream: async () => {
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
    fetchStream: async () => new Response(),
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

describe('ConversationPanelBroker panel following', () => {
  it('opens the chat in the run tab the user switches to, not in background', async () => {
    const f = interactiveFixture()
    f.tabs.push(
      tab(11, { url: 'http://site/b' }),
      tab(12, { url: 'http://user' }),
    )
    f.openPanelState(10, true)
    f.selections['10'] = 'chat'
    await f.broker.reconcile(
      assignments([assignment(11, 'chat', 'r1', 'completed')]),
    )

    await f.broker.noteTabActivated(12, 1)
    expect(f.opened).toEqual([])

    await f.broker.noteTabActivated(11, 1)
    expect(f.opened).toEqual([{ tabId: 11, windowId: 1 }])
  })

  it('does not open a tab the user just closed the panel in, nor for an unrelated tab', async () => {
    const f = interactiveFixture()
    f.tabs.push(
      tab(11, { url: 'http://site/b' }),
      tab(12, { url: 'http://user' }),
    )
    f.openPanelState(11, true)
    f.selections['11'] = 'chat'
    f.openPanelState(12, false)
    await f.broker.reconcile(
      assignments([
        assignment(11, 'chat', 'r1', 'running'),
        assignment(12, 'chat', 'r1', 'running'),
      ]),
    )
    // The panel opened in 11, then the user closed it there and clicked 12.
    await f.broker.notePanelOpened(11)
    f.openPanelState(11, false)
    await f.broker.notePanelClosed(11)
    await f.broker.noteTabActivated(12, 1)

    expect(f.opened).toEqual([])
  })

  it('keeps a panel closed for the agent chat when another chat was picked in it', async () => {
    const f = interactiveFixture()
    f.tabs[0].active = false
    f.tabs.push(
      tab(11, { url: 'http://site/b', active: true }),
      tab(12, { url: 'http://site/c' }),
    )
    f.openPanelState(10, true)
    f.selections['10'] = 'agent-chat'
    await f.broker.reconcile(
      working(
        assignments([assignment(11, 'agent-chat', 'r1', 'running')]),
        [11],
      ),
    )
    expect(f.opened).toEqual([{ tabId: 11, windowId: 1 }])
    await f.broker.notePanelOpened(11)
    // The user picks another chat there, which gives up the tab's routing.
    f.selections['11'] = 'picked'
    await f.broker.reconcile(assignments([]))
    f.openPanelState(11, false)
    await f.broker.notePanelClosed(11, 1)

    f.tabs[1].active = false
    f.tabs[2].active = true
    await f.broker.noteTabActivated(12, 1)
    f.tabs[2].active = false
    f.tabs[1].active = true
    await f.broker.noteTabActivated(11, 1)
    expect(f.opened).toHaveLength(1)

    // Opening the panel again takes the whole close back.
    f.openPanelState(11, true)
    await f.broker.notePanelOpened(11)
    expect(f.local.closed).toEqual({})
  })

  it('keeps an empty panel closed in the tab the agent works in', async () => {
    const f = interactiveFixture()
    f.tabs[0].active = false
    f.tabs.push(tab(11, { url: 'http://site/b', active: true }))
    f.openPanelState(10, true)
    f.selections['10'] = 'chat'
    f.openPanelState(11, true)
    await f.broker.notePanelOpened(11)
    const route = (tabId: number) => ({
      ...assignments([assignment(tabId, 'chat', 'r1', 'running')]),
      workingTabs: [{ tabId: 11, conversationId: 'chat', runId: 'r1' }],
    })
    await f.broker.reconcile(route(10))
    f.openPanelState(11, false)
    await f.broker.notePanelClosed(11, 1)

    await f.broker.reconcile(route(13))

    expect(f.opened).toEqual([])
  })

  for (const restarted of [false, true]) {
    it(`keeps a close when the server speaks before it is judged (worker restarted: ${restarted})`, async () => {
      const f = interactiveFixture()
      f.tabs[0].active = false
      f.tabs.push(tab(11, { url: 'http://site/b', active: true }))
      f.openPanelState(10, true)
      f.selections['10'] = 'chat'
      f.openPanelState(11, true)
      f.selections['11'] = 'chat'
      const routes = [
        assignment(10, 'chat', 'r1', 'running'),
        assignment(11, 'chat', 'r1', 'running'),
      ]
      await f.broker.reconcile(assignments(routes))
      await f.broker.notePanelOpened(11)

      const broker = restarted ? f.restart() : f.broker
      f.openPanelState(11, false)
      const judged = broker.notePanelClosing(11, 1)
      await broker.reconcile(
        assignments([...routes, assignment(13, 'chat', 'r1', 'running')]),
      )
      await judged
      await broker.noteTabActivated(11, 1)

      expect(f.opened).toEqual([])
      expect(f.local.closed).toEqual({ '11:chat': true })
      expect(f.local.pendingOpen).toEqual({})
    })
  }

  it('restores a front panel at once when another tab closing closed it', async () => {
    const f = interactiveFixture()
    f.tabs[0].active = false
    f.tabs.push(
      tab(11, { url: 'http://site/c', active: true }),
      tab(12, { url: 'http://site/d' }),
    )
    f.openPanelState(11, true)
    f.selections['11'] = 'chat'
    await f.broker.reconcile(
      assignments([assignment(11, 'chat', 'r1', 'completed')]),
    )
    await f.broker.notePanelOpened(11)
    f.openPanelState(11, false)
    const judged = f.broker.notePanelClosing(11, 1)
    f.tabs.splice(2, 1)
    await f.broker.removeTab(12, 1, false)
    expect(f.opened).toEqual([{ tabId: 11, windowId: 1 }])
    await judged
    expect(f.local.closed).toEqual({})
  })

  it('makes up for an open held back by a close that was not the user', async () => {
    const f = interactiveFixture()
    f.tabs[0].active = false
    f.tabs.push(tab(11, { url: 'http://site/b', active: true }))
    f.openPanelState(10, true)
    f.selections['10'] = 'chat'
    await f.broker.removeTab(12, 1, false)
    const routed = assignments([assignment(11, 'chat', 'r1', 'running')])
    const judged = f.broker.notePanelClosing(11, 1)
    await f.broker.reconcile(routed)
    expect(f.opened).toEqual([])
    await judged
    expect(f.opened).toEqual([{ tabId: 11, windowId: 1 }])
    expect(f.local.pendingOpen).toEqual({})
  })

  it('takes a home chat along to a website opened while a close is judged', async () => {
    const f = interactiveFixture()
    f.tabs[0].url = 'https://example.com/'
    f.local.homeChats['10'] = 'chat'
    // Another tab closing told of a close here too.
    await f.broker.removeTab(12, 1, false)
    const judged = f.broker.notePanelClosing(10, 1)
    await f.broker.noteTabUpdated(10, 'https://example.com/', 1)
    expect(f.opened).toEqual([])
    await judged
    expect(f.opened).toEqual([{ tabId: 10, windowId: 1 }])
    expect(f.requests).toEqual([{ tabId: 10, conversationId: 'chat' }])
  })

  it('opens a held back panel only once its tab is in front', async () => {
    const f = interactiveFixture()
    f.tabs[0].url = 'https://example.com/'
    f.local.homeChats['10'] = 'chat'
    await f.broker.removeTab(12, 1, false)
    const judged = f.broker.notePanelClosing(10, 1)
    await f.broker.noteTabUpdated(10, 'https://example.com/', 1)
    f.tabs[0].active = false
    await judged
    expect(f.opened).toEqual([])
    f.tabs[0].active = true
    await f.broker.noteTabActivated(10, 1)
    expect(f.opened).toEqual([{ tabId: 10, windowId: 1 }])
  })

  it('opens the panel by itself again after a close that was not the user', async () => {
    const f = interactiveFixture()
    f.tabs[0].active = false
    f.tabs.push(tab(11, { url: 'http://site/b', active: true }))
    f.openPanelState(10, true)
    f.selections['10'] = 'chat'
    f.openPanelState(11, true)
    f.selections['11'] = 'chat'
    await f.broker.reconcile(
      assignments([assignment(11, 'chat', 'r1', 'running')]),
    )
    await f.broker.notePanelOpened(11)
    // Switching tabs or windows tells of a close while the panel stays open.
    await Promise.all([
      f.broker.notePanelClosing(11, 1),
      f.broker.notePanelClosing(11, 1),
    ])
    expect(f.local.closed).toEqual({})

    f.openPanelState(11, false)
    await f.broker.noteTabActivated(11, 1)
    expect(f.opened).toEqual([{ tabId: 11, windowId: 1 }])
  })

  it('ignores a close event while the panel is still open', async () => {
    const f = interactiveFixture()
    f.tabs.push(tab(11, { url: 'http://site/b' }))
    f.openPanelState(11, true)
    f.selections['11'] = 'chat'
    await f.broker.notePanelOpened(11)
    await f.broker.notePanelClosed(11)
    expect(f.local.closed).toEqual({})
    expect(f.local.open['11']).toEqual({ conversationId: 'chat' })
  })

  it('keeps a user close across a worker restart but still opens after a real open', async () => {
    const f = interactiveFixture()
    f.tabs.push(tab(11, { url: 'http://site/b' }))
    f.openPanelState(11, true)
    f.selections['11'] = 'chat'
    await f.broker.reconcile(
      assignments([assignment(11, 'chat', 'r1', 'running')]),
    )
    await f.broker.notePanelOpened(11)
    f.openPanelState(11, false)
    await f.broker.notePanelClosed(11)
    f.selections['12'] = 'chat'
    f.tabs[0].active = false
    f.tabs[1].active = true
    f.openPanelState(12, true)

    const restarted = f.restart()
    await restarted.noteTabActivated(11, 1)
    expect(f.opened).toEqual([])

    // The user opens the panel in 11 again; it is open, and stays open.
    f.openPanelState(11, true)
    await restarted.notePanelOpened(11)
    expect(f.local.open['11']).toEqual({ conversationId: 'chat' })
  })

  it('moves the panel to the tab in front when the active panel tab closes', async () => {
    const f = interactiveFixture()
    f.tabs[0].active = false
    f.tabs.push(
      tab(11, { url: 'http://site/b', active: true }),
      tab(12, { url: 'http://site/c' }),
    )
    f.openPanelState(11, true)
    f.selections['11'] = 'chat'
    await f.broker.reconcile(
      assignments([assignment(11, 'chat', 'r1', 'completed')]),
    )
    await f.broker.notePanelOpened(11)

    f.tabs.splice(1, 1)
    f.tabs[1].active = true
    await f.broker.removeTab(11, 1, true)

    expect(f.opened).toEqual([{ tabId: 12, windowId: 1 }])
    expect(f.requests).toEqual([{ tabId: 12, conversationId: 'chat' }])
  })

  it('does not open a background panel tab chat in the user tab in front', async () => {
    const f = interactiveFixture()
    f.tabs[0].active = false
    f.tabs.push(
      tab(11, { url: 'http://site/b' }),
      tab(12, { url: 'http://site/c', active: true }),
    )
    f.openPanelState(11, true)
    f.selections['11'] = 'chat'
    await f.broker.reconcile(
      assignments([assignment(11, 'chat', 'r1', 'completed')]),
    )
    await f.broker.notePanelOpened(11)

    f.tabs.splice(1, 1)
    await f.broker.removeTab(11, 1, false)

    expect(f.opened).toEqual([])
    expect(f.requests).toEqual([])
    expect(f.panelOpen.get(12)).toBeFalsy()
  })

  it('restores a front panel the browser closed when an unrelated tab closes', async () => {
    const f = interactiveFixture()
    f.tabs[0].active = false
    f.tabs.push(
      tab(11, { url: 'http://site/c', active: true }),
      tab(12, { url: 'http://site/d' }),
    )
    f.openPanelState(11, true)
    f.selections['11'] = 'other-chat'
    await f.broker.reconcile(
      assignments([assignment(11, 'other-chat', 'r1', 'completed')]),
    )
    await f.broker.notePanelOpened(11)
    f.tabs.splice(2, 1)
    f.openPanelState(11, false)

    await f.broker.removeTab(12, 1, false)

    expect(f.opened).toEqual([{ tabId: 11, windowId: 1 }])
    expect(f.requests).toEqual([])
    expect(f.local.open['11']).toEqual({ conversationId: 'other-chat' })
  })

  it('brings a new chat back empty, not the chat that was left for it', async () => {
    const f = interactiveFixture()
    f.tabs[0].active = false
    f.tabs.push(
      tab(11, { url: 'http://site/c', active: true }),
      tab(12, { url: 'http://site/d' }),
      tab(13, { url: 'http://site/e' }),
    )
    f.openPanelState(11, true)
    f.selections['11'] = 'old-chat'
    await f.broker.notePanelOpened(11)
    const closeBackgroundTab = async (tabId: number) => {
      f.tabs.splice(
        f.tabs.findIndex((each) => each.id === tabId),
        1,
      )
      f.openPanelState(11, false)
      await f.broker.removeTab(tabId, 1, false)
    }
    await closeBackgroundTab(12)
    expect(f.requests).toEqual([{ tabId: 11, conversationId: 'old-chat' }])
    f.openPanelState(11, true)
    await f.broker.notePanelOpened(11)

    delete f.selections['11']
    await f.broker.leavePanelChat(11, 'old-chat')
    expect(f.local.open['11']).toEqual({})
    await closeBackgroundTab(13)

    expect(f.opened).toHaveLength(2)
    expect(f.requests).toHaveLength(1)
  })

  describe('a new chat in the tab in front', () => {
    /** Tab 11 in front shows `chat`; 12 is another tab of the window. */
    const start = async (chat: string) => {
      const f = interactiveFixture()
      f.tabs[0].active = false
      f.tabs.push(
        tab(11, { url: 'http://site/c', active: true }),
        tab(12, { url: 'http://site/d' }),
      )
      f.openPanelState(11, true)
      f.selections['11'] = chat
      await f.broker.notePanelOpened(11)
      return f
    }
    type Fixture = Awaited<ReturnType<typeof start>>
    const newChat = async (f: Fixture, left: string) => {
      delete f.selections['11']
      await f.broker.leavePanelChat(11, left)
    }
    const close = async (f: Fixture, tabId: number, wasActive = false) => {
      f.tabs.splice(
        f.tabs.findIndex((each) => each.id === tabId),
        1,
      )
      f.openPanelState(11, false)
      await f.broker.removeTab(tabId, 1, wasActive)
    }
    const expectEmptyPanel = (f: Fixture) => {
      expect(f.opened).toEqual([{ tabId: 11, windowId: 1 }])
      expect(f.requests).toEqual([])
      expect(f.local.open['11']).toEqual({})
    }

    it('stays after a chat was picked from the history before it', async () => {
      const f = await start('first')
      f.selections['11'] = 'picked'
      await newChat(f, 'picked')
      await close(f, 12)
      expectEmptyPanel(f)
    })

    it('stays while the server still routes the old chat to the tab', async () => {
      const f = await start('old')
      await f.broker.reconcile(
        assignments([assignment(11, 'old', 'r1', 'completed')]),
      )
      await newChat(f, 'old')
      await close(f, 12)
      expectEmptyPanel(f)
    })

    it('stays when the tab in front of it, with a chat, is closed', async () => {
      const f = await start('old')
      await newChat(f, 'old')
      f.tabs[1].active = false
      f.tabs[2].active = true
      f.openPanelState(12, true)
      f.selections['12'] = 'other'
      await f.broker.notePanelOpened(12)
      f.tabs[1].active = true
      await close(f, 12, true)
      expectEmptyPanel(f)
    })

    it('stays when the old chat worked in the tab and is open elsewhere', async () => {
      const f = await start('old')
      f.openPanelState(10, true)
      f.selections['10'] = 'old'
      await f.broker.reconcile(
        working(assignments([assignment(10, 'old', 'r1', 'running')]), [11]),
      )
      await newChat(f, 'old')
      await close(f, 12)
      expectEmptyPanel(f)
    })
  })

  describe('a background tab that is put to sleep', () => {
    /** Tab 11 in front has its panel open; 12 is the one that goes to sleep. */
    const start = async (chat?: string) => {
      const f = interactiveFixture()
      f.tabs[0].active = false
      f.tabs.push(
        tab(11, { url: 'http://site/c', active: true }),
        tab(12, { url: 'http://site/d' }),
      )
      f.openPanelState(11, true)
      if (chat) f.selections['11'] = chat
      await f.broker.notePanelOpened(11)
      return f
    }
    /** The browser tells of the closed panel first, and only then why. */
    const sleep = async (f: Awaited<ReturnType<typeof start>>) => {
      f.openPanelState(11, false)
      const closing = f.broker.notePanelClosing(11, 1)
      f.tabs[2] = { ...tab(20, { url: 'http://site/d' }), discarded: true }
      await f.broker.replaceTab(20, 12)
      f.openPanelState(11, f.opened.length > 0)
      await closing
    }

    it('leaves the panel in front open with its chat', async () => {
      const f = await start('chat')
      await sleep(f)
      expect(f.opened).toEqual([{ tabId: 11, windowId: 1 }])
      expect(f.local.closed).toEqual({})
      expect(f.local.open['11']).toEqual({ conversationId: 'chat' })
    })

    it('leaves a new chat in front open as it is', async () => {
      const f = await start()
      await sleep(f)
      expect(f.opened).toEqual([{ tabId: 11, windowId: 1 }])
      expect(f.requests).toEqual([])
      expect(f.local.open['11']).toEqual({})
    })

    it('opens nothing where the user had closed the panel', async () => {
      const f = await start('chat')
      f.openPanelState(11, false)
      await f.broker.notePanelClosed(11, 1)
      f.tabs[2] = { ...tab(20, { url: 'http://site/d' }), discarded: true }
      await f.broker.replaceTab(20, 12)
      expect(f.opened).toEqual([])
      expect(f.local.closed).toEqual({ '11:chat': true })
    })

    it('leaves a panel closed that the user closes in another window', async () => {
      const f = await start('chat')
      f.tabs.push({
        ...tab(30, { url: 'http://site/e', active: true }),
        windowId: 2,
      })
      f.openPanelState(30, true)
      f.selections['30'] = 'other'
      await f.broker.notePanelOpened(30)
      f.tabs[2] = { ...tab(20, { url: 'http://site/d' }), discarded: true }
      const replaced = f.broker.replaceTab(20, 12)
      f.openPanelState(30, false)
      await Promise.all([replaced, f.broker.notePanelClosing(30, 2)])
      expect(f.opened).toEqual([])
      expect(f.local.closed).toEqual({ '30:other': true })
    })

    it('opens nothing in another window', async () => {
      const f = await start('chat')
      f.openPanelState(11, false)
      f.tabs[2] = {
        ...tab(20, { url: 'http://site/d' }),
        windowId: 2,
        discarded: true,
      }
      await f.broker.replaceTab(20, 12)
      expect(f.opened).toEqual([])
    })
  })

  for (const url of [
    'chrome://newtab/',
    'chrome://newtab/#/home/chat?conversationId=chat',
    'chrome-extension://roo/app.html#/settings',
  ]) {
    describe(`a panel opened beside ${url}`, () => {
      const start = async (isFrontActive = true) => {
        const f = interactiveFixture()
        f.tabs[0].active = false
        f.tabs.push(
          tab(11, { url, active: isFrontActive }),
          tab(12, { url: 'http://site/d', active: !isFrontActive }),
        )
        f.openPanelState(11, true)
        f.selections['11'] = 'chat'
        await f.broker.notePanelOpened(11)
        return f
      }

      it('comes back when a background tab closes', async () => {
        const f = await start()
        f.openPanelState(11, false)
        f.tabs.pop()
        await f.broker.removeTab(12, 1)
        expect(f.opened).toEqual([{ tabId: 11, windowId: 1 }])
        expect(f.selections['11']).toBe('chat')
        expect(f.local.closed).toEqual({})
      })

      it('comes back when a background tab goes to sleep', async () => {
        const f = await start()
        f.openPanelState(11, false)
        f.tabs[2] = { ...tab(20, { url: 'http://site/d' }), discarded: true }
        await f.broker.replaceTab(20, 12)
        expect(f.opened).toEqual([{ tabId: 11, windowId: 1 }])
      })

      it('comes back when the tab in front of it closes', async () => {
        const f = await start(false)
        f.openPanelState(12, true)
        f.selections['12'] = 'other'
        await f.broker.notePanelOpened(12)
        f.openPanelState(11, false)
        f.tabs.pop()
        f.tabs[1].active = true
        await f.broker.removeTab(12, 1, true)
        expect(f.opened).toEqual([{ tabId: 11, windowId: 1 }])
        expect(f.selections['11']).toBe('chat')
      })

      it('stays closed when the user closed it', async () => {
        const f = await start()
        f.openPanelState(11, false)
        await f.broker.notePanelClosed(11, 1)
        f.tabs.pop()
        await f.broker.removeTab(12, 1)
        expect(f.opened).toEqual([])
      })
    })
  }

  describe('an empty panel that is gone without the user closing it', () => {
    const start = async () => {
      const f = interactiveFixture()
      f.tabs.push(
        tab(11, { url: 'http://site/c' }),
        tab(12, { url: 'http://site/d' }),
      )
      f.openPanelState(11, true)
      await f.broker.notePanelOpened(11)
      f.openPanelState(11, false)
      return f
    }
    const agentWorksThere = async (
      f: Awaited<ReturnType<typeof start>>,
    ): Promise<void> => {
      f.openPanelState(10, true)
      f.selections['10'] = 'chat'
      await f.broker.reconcile(
        working(assignments([assignment(10, 'chat', 'r1', 'running')]), [11]),
      )
      f.tabs[0].active = false
      f.tabs[1].active = true
      await f.broker.noteTabActivated(11, 1)
      expect(f.opened).toEqual([{ tabId: 11, windowId: 1 }])
      expect(f.local.open['11']).toEqual({ conversationId: 'chat' })
    }

    it('follows the agent into a tab that was asleep', async () => {
      const f = await start()
      f.tabs[1].discarded = true
      await f.broker.notePanelClosed(11, 1)
      expect(f.local.open['11']).toEqual({})
      f.tabs[1].discarded = false
      await agentWorksThere(f)
    })

    it('follows the agent when it closed together with another tab', async () => {
      const f = await start()
      f.tabs.splice(2, 1)
      await f.broker.removeTab(12, 1, false)
      await f.broker.notePanelClosed(11, 1)
      expect(f.local.open['11']).toEqual({})
      await agentWorksThere(f)
    })
  })

  it('keeps the receipt of a panel that shows another chat by now', async () => {
    const f = interactiveFixture()
    f.tabs.push(tab(11, { url: 'http://site/c' }))
    f.openPanelState(11, true)
    f.selections['11'] = 'next-chat'
    await f.broker.notePanelOpened(11)
    await f.broker.leavePanelChat(11, 'old-chat')
    expect(f.local.open['11']).toEqual({ conversationId: 'next-chat' })
    await f.broker.leavePanelChat(12, 'old-chat')
    expect(f.local.open['12']).toBeUndefined()
  })

  it('stops retrying a panel that cannot open on a restricted page', async () => {
    const f = interactiveFixture()
    f.tabs[0].active = false
    f.tabs.push(tab(11, { url: 'chrome://settings', active: true }))
    f.failOpenTabs.add(11)
    f.openPanelState(10, true)
    f.selections['10'] = 'chat'
    await f.broker.reconcile(
      assignments([assignment(11, 'chat', 'r1', 'completed')]),
    )
    await f.broker.noteTabActivated(11, 1)
    await f.broker.reconcile(
      assignments([assignment(11, 'chat', 'r1', 'completed')]),
    )
    expect(f.openAttempts).toEqual([11])

    f.failOpenTabs.delete(11)
    f.tabs[1].url = 'http://site/page'
    await f.broker.noteTabUpdated(11, 'http://site/page', 1)
    await f.broker.noteTabActivated(11, 1)
    expect(f.opened).toEqual([{ tabId: 11, windowId: 1 }])
  })

  it('reopens the panel in a tab replaced by the browser when it was open', async () => {
    const f = interactiveFixture()
    f.tabs[0].active = false
    f.tabs.push(tab(11, { url: 'http://site/b', active: true }))
    f.openPanelState(11, true)
    f.selections['11'] = 'chat'
    await f.broker.reconcile(
      assignments([assignment(11, 'chat', 'r1', 'completed')]),
    )
    await f.broker.notePanelOpened(11)
    f.tabs.push(tab(20, { url: 'http://site/b', active: true }))

    await f.broker.replaceTab(20, 11)

    expect(f.opened).toEqual([{ tabId: 20, windowId: 1 }])
  })

  it('restores the front tab its own chat when closing another panel tab closes it', async () => {
    const f = interactiveFixture()
    f.tabs[0].active = false
    f.tabs.push(
      tab(11, { url: 'http://site/b' }),
      tab(12, { url: 'http://site/c', active: true }),
    )
    f.openPanelState(11, true)
    f.selections['11'] = 'chat'
    f.openPanelState(12, true)
    f.selections['12'] = 'other-chat'
    await f.broker.reconcile(
      assignments([
        assignment(11, 'chat', 'r1', 'completed'),
        assignment(12, 'other-chat', 'r2', 'completed'),
      ]),
    )
    await f.broker.notePanelOpened(11)
    await f.broker.notePanelOpened(12)
    f.tabs.splice(1, 1)
    f.openPanelState(11, false)
    f.openPanelState(12, false)

    await f.broker.removeTab(11, 1, false)

    expect(f.opened).toEqual([{ tabId: 12, windowId: 1 }])
    expect(f.requests).toEqual([])
    expect(f.local.open['12']).toEqual({ conversationId: 'other-chat' })
  })

  it('waits to reopen a replaced tab that was asleep until it is activated', async () => {
    const f = interactiveFixture()
    f.tabs[0].active = false
    f.tabs.push(tab(11, { url: 'http://site/b', active: true }))
    f.openPanelState(11, true)
    f.selections['11'] = 'chat'
    await f.broker.reconcile(
      assignments([assignment(11, 'chat', 'r1', 'completed')]),
    )
    await f.broker.notePanelOpened(11)
    f.tabs[1].active = false
    f.tabs.push(tab(20, { url: 'http://site/b', active: false }))

    await f.broker.replaceTab(20, 11)
    expect(f.opened).toEqual([])
    f.tabs[2].active = true
    await f.broker.noteTabActivated(20, 1)
    expect(f.opened).toEqual([{ tabId: 20, windowId: 1 }])
  })

  it('does not count a browser close on a sleeping tab as the user closing it', async () => {
    const f = interactiveFixture()
    f.tabs[0].active = false
    f.tabs.push(tab(11, { url: 'http://site/b', active: true }))
    f.openPanelState(11, true)
    f.selections['11'] = 'chat'
    await f.broker.reconcile(
      assignments([assignment(11, 'chat', 'r1', 'completed')]),
    )
    await f.broker.notePanelOpened(11)
    f.tabs.push({ ...tab(20, { url: 'http://site/b' }), discarded: true })
    f.tabs.splice(1, 1)
    await f.broker.notePanelClosed(11)
    expect(f.local.open['11']).toEqual({ conversationId: 'chat' })

    await f.broker.replaceTab(20, 11)
    f.tabs[1] = { ...f.tabs[1], discarded: false, active: true }
    await f.broker.noteTabActivated(20, 1)
    expect(f.opened).toEqual([{ tabId: 20, windowId: 1 }])
  })

  it('opens the panel in a home page chat tab that becomes a website', async () => {
    const f = interactiveFixture()
    f.tabs.push(tab(11, { url: 'chrome-extension://id/app.html#/home/chat' }))
    await f.broker.reconcile(
      assignments([
        {
          tabId: 11,
          conversationId: 'chat',
          runId: 'r1',
          status: 'completed',
        },
      ]),
    )
    expect(f.local.homeChats['11']).toBe('chat')

    f.tabs[1].url = 'http://site/page'
    await f.broker.noteTabUpdated(11, 'http://site/page', 1)

    expect(f.opened).toEqual([{ tabId: 11, windowId: 1 }])
  })

  it('does not bring back a chat the home page left when a website opens there', async () => {
    const f = interactiveFixture()
    f.tabs[0].url = 'chrome://newtab/#/home/chat?conversationId=old'
    const routed = assignments([assignment(10, 'old', 'r1', 'completed')])
    delete routed.assignments[0]?.autoOpenId
    await f.broker.reconcile(routed)
    expect(f.local.homeChats['10']).toBe('old')

    // New conversation: the address and one server message still name the chat.
    await f.broker.leaveHomeChat(10, 'old')
    await f.broker.reconcile({ ...routed, runningConversations: [] })
    f.tabs[0].url = 'chrome://newtab/#/home/chat'
    await f.broker.noteTabUpdated(10, f.tabs[0].url, 1)
    await f.broker.reconcile(assignments([]))
    expect(f.local.homeChats).toEqual({})

    f.tabs[0].url = 'https://example.com/'
    await f.broker.noteTabUpdated(10, f.tabs[0].url, 1)
    expect(f.opened).toEqual([])
    expect(f.requests).toEqual([])
  })

  it('remembers what a home page left when the browser replaces its tab', async () => {
    const f = interactiveFixture()
    f.tabs[0].url = 'chrome://newtab/#/home/chat'
    await f.broker.reconcile(
      assignments([
        {
          tabId: 10,
          conversationId: 'old',
          runId: 'r1',
          status: 'completed',
        },
      ]),
    )
    await f.broker.leaveHomeChat(10, 'old')
    f.tabs.splice(0, 1, tab(20, { url: f.tabs[0].url, active: true }))
    await f.broker.replaceTab(20, 10)
    await f.broker.noteTabUpdated(20, f.tabs[0].url, 1)
    expect(f.local.homeChats).toEqual({})
  })

  it('does not move a chat the home page left to the next tab', async () => {
    const f = interactiveFixture()
    f.tabs[0].url = 'chrome://newtab/#/home/chat'
    f.local.homeChats['10'] = 'old'
    await f.broker.leaveHomeChat(10, 'old')
    f.tabs.splice(0, 1, tab(12, { url: 'https://example.com/', active: true }))
    await f.broker.removeTab(10, 1, true)
    expect(f.opened).toEqual([])
    expect(f.requests).toEqual([])
  })

  it('keeps a home chat the server stopped routing, and one opened again', async () => {
    const f = interactiveFixture()
    f.tabs[0].url = 'chrome://newtab/#/home/chat'
    f.local.homeChats['10'] = 'chat'
    await f.broker.reconcile(assignments([]))
    expect(f.local.homeChats['10']).toBe('chat')

    await f.broker.leaveHomeChat(10, 'chat')
    f.tabs[0].url = 'chrome://newtab/#/home/chat?conversationId=chat'
    await f.broker.noteTabUpdated(10, f.tabs[0].url, 1)
    // A late word about another chat changes nothing.
    await f.broker.leaveHomeChat(10, 'other')
    f.tabs[0].url = 'https://example.com/'
    await f.broker.noteTabUpdated(10, f.tabs[0].url, 1)
    expect(f.opened).toEqual([{ tabId: 10, windowId: 1 }])
    expect(f.requests).toEqual([{ tabId: 10, conversationId: 'chat' }])
  })

  it('never changes the chat of a panel that is already showing another one', async () => {
    const f = interactiveFixture()
    f.tabs.push(
      tab(11, { url: 'http://site/b' }),
      tab(12, { url: 'http://site/c' }),
    )
    f.openPanelState(11, true)
    f.selections['11'] = 'other-chat'
    f.openPanelState(12, true)
    f.selections['12'] = 'chat'
    f.openPanelState(13, false)
    f.tabs.push(tab(13, { url: 'http://site/d' }))
    await f.broker.reconcile(
      assignments([
        assignment(11, 'chat', 'r1', 'running'),
        assignment(12, 'chat', 'r1', 'running'),
      ]),
    )
    f.tabs[1].active = false
    f.tabs[2].active = true
    await f.broker.noteTabActivated(11, 1)

    expect(f.opened).toEqual([])
    expect(f.requests).toEqual([])
  })

  it('reopens a replaced sleeping tab when its window gains focus', async () => {
    const f = interactiveFixture()
    f.tabs[0].active = false
    f.tabs.push(tab(11, { url: 'http://site/b', active: true }))
    f.openPanelState(11, true)
    f.selections['11'] = 'chat'
    await f.broker.reconcile(
      assignments([assignment(11, 'chat', 'r1', 'completed')]),
    )
    await f.broker.notePanelOpened(11)
    f.tabs[1].active = false
    f.tabs.push(tab(20, { url: 'http://site/b', active: false }))
    await f.broker.replaceTab(20, 11)
    expect(f.opened).toEqual([])

    f.tabs[0].active = false
    f.tabs[2].active = true
    await f.broker.noteWindowFocused(1)

    expect(f.opened).toEqual([{ tabId: 20, windowId: 1 }])
  })

  it('takes a home chat from the URL and never opens over extension pages', async () => {
    const f = interactiveFixture()
    f.tabs.push(tab(11, { url: 'chrome-extension://id/app.html#/home/chat' }))
    f.local.homeChats['11'] = 'old-chat'
    await f.broker.noteTabUpdated(
      11,
      'chrome-extension://id/app.html#/home/chat?conversationId=new-chat',
      1,
    )
    expect(f.local.homeChats['11']).toBe('new-chat')

    await f.broker.noteTabUpdated(
      11,
      'chrome-extension://id/app.html#/settings',
      1,
    )
    expect(f.opened).toEqual([])
    expect(f.local.homeChats['11']).toBeUndefined()
  })

  it('moves the chat the panel was showing when its tab closes', async () => {
    const f = interactiveFixture()
    f.tabs[0].active = false
    f.tabs.push(
      tab(11, { url: 'http://site/b', active: true }),
      tab(12, { url: 'http://site/c' }),
    )
    f.openPanelState(11, true)
    f.selections['11'] = 'shown'
    await f.broker.reconcile(
      assignments([assignment(11, 'routed', 'r1', 'completed')]),
    )
    await f.broker.notePanelOpened(11)
    f.tabs.splice(1, 1)
    f.tabs[1].active = true

    await f.broker.removeTab(11, 1, true)

    expect(f.opened).toEqual([{ tabId: 12, windowId: 1 }])
    expect(f.requests).toEqual([{ tabId: 12, conversationId: 'shown' }])
  })

  it('refreshes a newly selected chat before reopening a replaced tab', async () => {
    const f = interactiveFixture()
    f.tabs[0].active = false
    f.tabs.push(tab(11, { url: 'http://site/b', active: true }))
    f.openPanelState(11, true)
    f.selections['11'] = 'old'
    await f.broker.reconcile(
      assignments([assignment(11, 'routed', 'r1', 'completed')]),
    )
    await f.broker.notePanelOpened(11)
    f.selections['11'] = 'newer'
    f.tabs[1].active = false
    f.tabs.push(tab(20, { url: 'http://site/b', active: true }))

    await f.broker.replaceTab(20, 11)

    expect(f.opened).toEqual([{ tabId: 20, windowId: 1 }])
    expect(f.requests).toEqual([{ tabId: 20, conversationId: 'newer' }])
  })

  it('sees a home chat page even when its panel still shows another chat', async () => {
    const f = interactiveFixture()
    f.tabs[0].active = false
    f.tabs.push(
      tab(11, {
        url: 'chrome-extension://id/app.html#/home/chat',
        active: false,
      }),
      tab(12, { url: 'http://site/b', active: true }),
    )
    f.openPanelState(11, true)
    f.selections['11'] = 'old'
    f.local.homeChats['11'] = 'chat'
    await f.broker.reconcile(
      assignments([assignment(12, 'chat', 'r1', 'completed')]),
    )

    await f.broker.noteTabActivated(12, 1)

    expect(f.opened).toEqual([{ tabId: 12, windowId: 1 }])
  })
})

describe('ConversationPanelBroker telling the server of a closed tab', () => {
  it('names the chat the tab showed, and that its panel has moved on', async () => {
    const f = interactiveFixture()
    f.tabs = [tab(10, { url: 'http://site/a', active: true })]
    f.selections['11'] = 'private'
    f.local.open['11'] = { conversationId: 'private' }

    await f.broker.removeTab(11, 1, true)
    expect(f.closedTabs).toEqual([{ closed: ['private'], shown: ['private'] }])

    // The last tab of the window: nothing shows the chat any more.
    f.tabs = [tab(30, { url: 'http://site/b', active: true, windowId: 2 })]
    f.selections['30'] = 'normal'
    await f.broker.removeTab(10, 1, true)
    expect(f.closedTabs.at(-1)).toEqual({
      closed: ['private'],
      shown: ['normal'],
    })
  })

  it('counts a tab the chat worked in, a home page and an unread tab list', async () => {
    const f = interactiveFixture()
    f.tabs = [
      tab(12, { url: 'http://site/b' }),
      tab(13, { url: 'chrome://newtab/?conversationId=at-home' }),
    ]
    f.local.worked = { '12': 'worked', '14': 'gone' }
    await f.broker.removeTab(11, 1)
    expect(f.closedTabs.at(-1)?.shown.toSorted()).toEqual(['at-home', 'worked'])

    f.failTabList = true
    await f.broker.removeTab(15, 1)
    expect(f.closedTabs.at(-1)?.shown.toSorted()).toEqual(['gone', 'worked'])
  })
})

interface InteractiveFixture {
  /** What the server was told of each closed tab. */
  closedTabs: Array<{ closed: string[]; shown: string[] }>
  failTabList: boolean
  tabs: Array<{
    id: number
    windowId: number
    url: string
    active: boolean
    discarded?: boolean
  }>
  selections: Record<string, string>
  local: {
    closed: Record<string, true>
    worked: Record<string, string>
    open: Record<string, { conversationId?: string }>
    homeChats: Record<string, string>
    pendingOpen: Record<string, string>
  }
  panelOpen: Map<number, boolean>
  failOpenTabs: Set<number>
  opened: Array<{ tabId: number; windowId: number }>
  openAttempts: number[]
  requests: Array<{ tabId: number; conversationId: string }>
  broker: ConversationPanelBroker
  restart(): ConversationPanelBroker
  openPanelState(tabId: number, open: boolean): void
}

function tab(
  id: number,
  options: {
    url: string
    active?: boolean
    windowId?: number
    discarded?: boolean
  },
) {
  return {
    id,
    windowId: options.windowId ?? 1,
    url: options.url,
    active: options.active ?? false,
    ...(options.discarded !== undefined && { discarded: options.discarded }),
  }
}

function interactiveFixture(): InteractiveFixture {
  const state: InteractiveFixture = {
    closedTabs: [],
    failTabList: false,
    tabs: [tab(10, { url: 'http://site/a', active: true })],
    selections: {},
    local: {
      closed: {},
      worked: {},
      open: {},
      homeChats: {},
      pendingOpen: {},
    },
    panelOpen: new Map(),
    failOpenTabs: new Set(),
    opened: [],
    openAttempts: [],
    requests: [],
    broker: undefined as unknown as ConversationPanelBroker,
    restart: () => undefined as unknown as ConversationPanelBroker,
    openPanelState(tabId, open) {
      state.panelOpen.set(tabId, open)
    },
  }
  const views: ConversationPanelViews = {}
  const deps: ConversationPanelBrokerDeps = {
    resolveServerUrl: async () => 'http://127.0.0.1:9000',
    fetch: async (_url, init) => {
      if (init.method === 'DELETE')
        state.closedTabs.push(JSON.parse(String(init.body)))
      return new Response()
    },
    fetchStream: async () => new Response(),
    getTab: async (tabId) => {
      const found = state.tabs.find((t) => t.id === tabId)
      if (!found) throw new Error(`no tab ${tabId}`)
      return found
    },
    listTabs: async () => {
      if (state.failTabList) throw new Error('no tabs')
      return state.tabs.map((t) => ({ ...t }))
    },
    isPanelOpen: async (tabId) => state.panelOpen.get(tabId) ?? false,
    readSelections: async () => ({ ...state.selections }),
    readLocalState: async () => structuredClone(state.local),
    writeLocalState: async (next) => {
      state.local = structuredClone(next)
    },
    requestConversation: async (tabId, conversationId) => {
      state.requests.push({ tabId, conversationId })
    },
    openPanel: async (target) => {
      state.openAttempts.push(target.tabId)
      if (state.failOpenTabs.has(target.tabId))
        throw new Error(`Panel did not open for tab ${target.tabId}`)
      state.opened.push(target)
      state.panelOpen.set(target.tabId, true)
    },
    readViews: async () => ({ ...views }),
    writeViews: async (next) => {
      for (const key of Object.keys(views)) delete views[key]
      Object.assign(views, next)
    },
    readGlow: async () => ({}),
    writeGlow: async () => {},
    writeRunning: async () => {},
    sendGlow: () => {},
    hasShownConfetti: async () => false,
    markConfettiShown: async () => {},
  }
  state.broker = new ConversationPanelBroker(deps)
  state.restart = () => new ConversationPanelBroker(deps)
  return state
}
