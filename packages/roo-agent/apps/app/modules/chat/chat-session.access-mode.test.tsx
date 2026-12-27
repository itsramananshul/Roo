/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { beforeEach, describe, expect, it } from 'bun:test'
import {
  browserState,
  connected,
  holdReply,
  mountSession,
  resetServer,
  routeRunToPanel,
  savedConversation,
  server,
} from './chat-session.test-harness'

// Loaded after the harness has installed the extension storage.
const { conversationPanelSelectionsStorage } = await import(
  '@/lib/browser/conversationPanelStorage'
)

type Mode = 'auto' | 'manual' | 'full'

/** The access modes the scripted server keeps, by conversation. */
const modes = new Map<string, Mode | null>()
let refuseMode = false
/** Whether the server never answers this kind of question for a mode. */
let modeHangs = (_method: string) => false
/** Runs when a message reaches the server, before it takes the turn's mode. */
let onTurn = async () => {}
/** Runs once the server has the message, before it answers. */
let beforeAnswer = async () => {}
/** Milliseconds until the server answers that it saved a pick. */
let savingMs = 0
const strictness = ['full', 'auto', 'manual']
const scripted = globalThis.fetch
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input as string, init)
  const path = new URL(request.url).pathname
  if (request.method === 'POST' && path === '/chat') {
    const turn = await request.clone().json()
    await onTurn()
    // Like the real server: a message never widens the mode of a chat.
    const known = modes.get(turn.conversationId) ?? 'full'
    if (strictness.indexOf(turn.accessMode) >= strictness.indexOf(known)) {
      modes.set(turn.conversationId, turn.accessMode)
    }
    await beforeAnswer()
  }
  const id = path.match(/^\/chat\/([^/]+)\/access-mode$/)?.[1]
  if (!id) return scripted(input, init)
  if (modeHangs(request.method)) {
    const signal = init?.signal
    await new Promise((_, reject) => {
      if (signal?.aborted) reject(signal.reason)
      signal?.addEventListener('abort', () => reject(signal.reason))
    })
  }
  if (refuseMode) return new Response(null, { status: 500 })
  if (!modes.has(id)) {
    return request.method === 'GET'
      ? Response.json({ accessMode: null, known: false })
      : new Response(null, { status: 404 })
  }
  if (request.method === 'PUT') {
    modes.set(id, (await request.json()).accessMode)
    await Bun.sleep(savingMs)
  }
  return Response.json({ accessMode: modes.get(id) ?? null })
}) as typeof fetch

const A = '00000000-0000-4000-8000-00000000000a'
const B = '00000000-0000-4000-8000-00000000000b'

function saveChat(id: string, mode: Mode | null) {
  savedConversation({ id, targetType: 'browseros' }, `ask ${id}`, 'answer')
  modes.set(id, mode)
}

const sentModes = () =>
  server.turns.map((turn) => (turn as { accessMode?: string }).accessMode)

async function openChat(id: string) {
  const panel = await mountSession(undefined, `/?conversationId=${id}`)
  await panel.settle()
  return panel
}

beforeEach(async () => {
  await resetServer()
  modes.clear()
  refuseMode = false
  modeHangs = () => false
  onTurn = async () => {}
  beforeAnswer = async () => {}
  savingMs = 0
})

describe('the access mode of a chat', () => {
  it('starts with Full access for someone who never picked one', async () => {
    const panel = await mountSession()
    expect(panel.session().accessMode).toBe('full')
    await panel.run((s) => s.sendMessage({ text: 'hello' }))
    expect(sentModes()).toEqual(['full'])
    await panel.unmount()
  })

  it('stays after the panel reloads', async () => {
    const before = await mountSession()
    await before.run((s) => s.setAccessMode('manual'))
    await before.run((s) => s.sendMessage({ text: 'hello' }))
    const id = before.session().conversationId
    saveChat(id, modes.get(id) ?? null)
    await before.unmount()

    const after = await openChat(id)
    expect(after.session().accessMode).toBe('manual')
    await after.run((s) => s.sendMessage({ text: 'more' }))
    expect(sentModes()).toEqual(['manual', 'manual'])
    await after.unmount()
  })

  it('does not carry over to another chat', async () => {
    saveChat(A, 'manual')
    saveChat(B, 'auto')
    const panel = await openChat(A)
    expect(panel.session().accessMode).toBe('manual')
    await panel.run((s) => s.openConversation(B))
    await panel.settle()
    expect(panel.session().conversationId).toBe(B)
    expect(panel.session().accessMode).toBe('auto')
    await panel.run((s) => s.sendMessage({ text: 'more' }))
    expect(sentModes()).toEqual(['auto'])
    await panel.unmount()
  })

  it('starts a new chat, here and after a reload, in the mode picked last', async () => {
    const panel = await mountSession()
    await panel.run((s) => s.setAccessMode('manual'))
    await panel.run((s) => s.setAccessMode('auto'))
    await panel.run((s) => s.resetConversation())
    expect(panel.session().accessMode).toBe('auto')
    await panel.unmount()

    const reloaded = await mountSession()
    expect(reloaded.session().accessMode).toBe('auto')
    await reloaded.run((s) => s.sendMessage({ text: 'hello' }))
    expect(sentModes()).toEqual(['auto'])
    await reloaded.unmount()
  })

  it('uses the stricter mode for an old chat without one', async () => {
    saveChat(A, null)
    const first = await openChat(A)
    // Never picked anything: today's default.
    expect(first.session().accessMode).toBe('full')
    await first.run((s) => s.setAccessMode('manual'))
    await first.run((s) => s.setAccessMode('full'))
    await first.unmount()

    saveChat(B, null)
    const old = await openChat(B)
    expect(old.session().accessMode).toBe('manual')
    await old.run((s) => s.sendMessage({ text: 'more' }))
    expect(sentModes()).toEqual(['manual'])
    await old.unmount()
  })

  it('uses the stricter mode when the saved one cannot be read', async () => {
    const panel = await mountSession()
    await panel.run((s) => s.setAccessMode('auto'))
    await panel.run((s) => s.setAccessMode('full'))
    await panel.unmount()
    saveChat(A, 'manual')
    refuseMode = true
    const opened = await openChat(A)
    await opened.run((s) => s.sendMessage({ text: 'more' }))
    expect(opened.session().accessMode).toBe('auto')
    expect(sentModes()).toEqual(['auto'])
    await opened.unmount()
  })

  it('tells the server at once when it changes in a chat', async () => {
    saveChat(A, 'full')
    const panel = await openChat(A)
    await panel.run((s) => s.setAccessMode('manual'))
    expect(modes.get(A)).toBe('manual')
    await panel.unmount()
  })

  it('follows a change made in another window', async () => {
    saveChat(A, 'full')
    const here = await openChat(A)
    const there = await openChat(A)
    await there.run((s) => s.setAccessMode('manual'))
    await here.settle()
    expect(here.session().accessMode).toBe('manual')
    // Even unannounced (another profile, a phone), the next message follows.
    modes.set(A, 'auto')
    await here.run((s) => s.sendMessage({ text: 'more' }))
    expect(here.session().accessMode).toBe('auto')
    expect(sentModes()).toEqual(['auto'])
    await here.unmount()
    await there.unmount()
  })

  it('shows the mode of a run that is routed to the panel', async () => {
    modes.set(B, 'manual')
    const panel = await mountSession()
    await panel.run(() =>
      routeRunToPanel({
        conversationId: B,
        runId: 'run-1',
        status: 'completed',
        messages: [
          { id: 'u', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
        ],
      }),
    )
    await panel.settle()
    expect(panel.session().conversationId).toBe(B)
    expect(panel.session().accessMode).toBe('manual')
    await panel.unmount()
  })

  it('sends Try again in the mode shown now', async () => {
    server.answer = () => ({ status: 500, error: 'broken' })
    const panel = await mountSession()
    await panel.run((s) => s.sendMessage({ text: 'hello' }))
    await panel.run((s) => s.setAccessMode('manual'))
    server.answer = () => 'ok'
    await panel.run((s) => s.retryLastTurn())
    expect(sentModes()).toEqual(['full', 'manual'])
    await panel.unmount()
  })

  it('keeps a change made while a message is on its way', async () => {
    saveChat(A, 'full')
    const panel = await openChat(A)
    server.answer = () => holdReply()
    onTurn = async () => {
      void panel.session().setAccessMode('manual')
      await Bun.sleep(10)
      expect(modes.get(A)).toBe('manual')
    }
    await panel.run((s) => s.sendMessage({ text: 'hello' }))
    await panel.settle()
    // The message was sent in the old mode, so the server hears of it again.
    expect(sentModes()).toEqual(['full'])
    expect(panel.session().accessMode).toBe('manual')
    expect(modes.get(A)).toBe('manual')
    await panel.unmount()
  })

  it('does not lose a change the server missed', async () => {
    saveChat(A, 'full')
    saveChat(B, 'full')
    const panel = await openChat(A)
    refuseMode = true
    await panel.run((s) => s.setAccessMode('manual'))
    expect(panel.session().accessMode).toBe('manual')
    refuseMode = false
    await panel.run((s) => s.openConversation(B))
    await panel.settle()
    expect(panel.session().accessMode).toBe('full')
    await panel.run((s) => s.openConversation(A))
    await panel.settle()
    expect(panel.session().accessMode).toBe('manual')
    expect(modes.get(A)).toBe('manual')
    await panel.unmount()
  })

  it('hands over a pick the server missed before the next message', async () => {
    saveChat(A, 'manual')
    const panel = await openChat(A)
    refuseMode = true
    await panel.run((s) => s.setAccessMode('full'))
    refuseMode = false
    let ranIn: Mode | null | undefined
    onTurn = async () => {
      ranIn = modes.get(A)
    }
    await panel.run((s) => s.sendMessage({ text: 'more' }))
    expect(ranIn).toBe('full')
    expect(sentModes()).toEqual(['full'])
    expect(panel.session().accessMode).toBe('full')
    await panel.unmount()
  })

  it('does not widen a chat without a mode through a pick elsewhere', async () => {
    saveChat(A, null)
    const setup = await mountSession()
    await setup.run((s) => s.setAccessMode('manual'))
    await setup.unmount()
    const old = await openChat(A)
    expect(old.session().accessMode).toBe('manual')
    const other = await mountSession()
    // The tab remembers the chat it showed; start a fresh one for the pick.
    await other.run((s) => s.resetConversation())
    await other.run((s) => s.setAccessMode('auto'))
    await other.run((s) => s.setAccessMode('full'))
    await old.settle()
    expect(old.session().accessMode).toBe('manual')
    await old.unmount()
    await other.unmount()
  })

  it('starts the full-page chat in the mode picked on the home page', async () => {
    const chat = await mountSession({
      origin: 'newtab',
      initialAccessMode: 'manual',
    })
    await chat.run((s) => s.sendMessage({ text: 'hello' }))
    expect(chat.session().accessMode).toBe('manual')
    expect(sentModes()).toEqual(['manual'])
    await chat.unmount()
  })

  describe('for someone who picked a stricter mode, then Full access again', () => {
    /** Leaves the panel in a chat of his, as he finds it before a new one. */
    async function pickedAndBack(strict: Mode) {
      saveChat(A, 'full')
      const panel = await openChat(A)
      await panel.run((s) => s.setAccessMode(strict))
      await panel.run((s) => s.setAccessMode('full'))
      return panel
    }

    /** What the button says before, while and after a message is sent. */
    async function sendWatched(
      panel: Awaited<ReturnType<typeof mountSession>>,
      text = 'hello',
    ) {
      const shown = [panel.session().accessMode]
      onTurn = async () => {
        shown.push(panel.session().accessMode)
      }
      await panel.run((s) => s.sendMessage({ text }))
      await panel.settle()
      return [...shown, panel.session().accessMode]
    }

    for (const strict of ['auto', 'manual'] as const) {
      it(`sends a new conversation in the mode shown (${strict})`, async () => {
        const panel = await pickedAndBack(strict)
        await panel.run((s) => s.resetConversation())
        await panel.settle()
        expect(await sendWatched(panel)).toEqual(['full', 'full', 'full'])
        expect(await sendWatched(panel, 'more')).toEqual([
          'full',
          'full',
          'full',
        ])
        expect(sentModes()).toEqual(['full', 'full'])
        await panel.unmount()
      })

      it(`sends the first message after a restart in the mode shown (${strict})`, async () => {
        await (await pickedAndBack(strict)).unmount()
        const panel = await mountSession()
        expect(await sendWatched(panel)).toEqual(['full', 'full', 'full'])
        expect(sentModes()).toEqual(['full'])
        await panel.unmount()
      })
    }

    it('sends the mode shown when the message follows the new conversation at once', async () => {
      const panel = await pickedAndBack('manual')
      await panel.run((s) => {
        s.resetConversation()
        panel.session().sendMessage({ text: 'hello' })
      })
      await panel.settle()
      expect(sentModes()).toEqual(['full'])
      expect(panel.session().accessMode).toBe('full')
      await panel.unmount()
    })

    it('sends the mode shown when the server cannot be asked', async () => {
      const panel = await pickedAndBack('manual')
      await panel.run((s) => s.resetConversation())
      refuseMode = true
      expect(await sendWatched(panel)).toEqual(['full', 'full', 'full'])
      expect(sentModes()).toEqual(['full'])
      await panel.unmount()
    })

    it('sends Try again in a new chat in the mode shown', async () => {
      const panel = await pickedAndBack('manual')
      await panel.run((s) => s.resetConversation())
      server.answer = () => ({ status: 500, error: 'broken' })
      expect(await sendWatched(panel)).toEqual(['full', 'full', 'full'])
      server.answer = () => 'ok'
      await panel.run((s) => s.retryLastTurn())
      expect(sentModes()).toEqual(['full', 'full'])
      await panel.unmount()
    })

    it('runs "Up next" messages of a new chat in the mode shown', async () => {
      const panel = await pickedAndBack('manual')
      await panel.run((s) => s.resetConversation())
      server.answer = () => holdReply()
      expect(await sendWatched(panel)).toEqual(['full', 'full', 'full'])
      await panel.run((s) => s.steerMessage({ text: 'and then' }))
      expect(panel.session().accessMode).toBe('full')
      // The server runs them in the mode it keeps for the chat.
      expect(modes.get(panel.session().conversationId)).toBe('full')
      await panel.unmount()
    })

    it('sends the mode shown in a second window', async () => {
      const here = await pickedAndBack('manual')
      const there = await mountSession()
      expect(await sendWatched(there)).toEqual(['full', 'full', 'full'])
      await here.run((s) => s.resetConversation())
      expect(await sendWatched(here)).toEqual(['full', 'full', 'full'])
      expect(sentModes()).toEqual(['full', 'full'])
      await here.unmount()
      await there.unmount()
    })

    it('sends the mode shown in the full-page chat', async () => {
      await (await pickedAndBack('manual')).unmount()
      // From the home page, which hands its mode over, and opened directly.
      for (const initialAccessMode of ['full', undefined] as const) {
        const chat = await mountSession({ origin: 'newtab', initialAccessMode })
        expect(await sendWatched(chat)).toEqual(['full', 'full', 'full'])
        await chat.unmount()
      }
      expect(sentModes()).toEqual(['full', 'full'])
    })

    it('sends a message that had to wait in the mode shown', async () => {
      await (await pickedAndBack('manual')).unmount()
      // A reopened panel remembers its last chat; clear it to start a new one.
      await conversationPanelSelectionsStorage.setValue({})
      expect(await conversationPanelSelectionsStorage.getValue()).toEqual({})
      connected.loading = true
      const panel = await mountSession()
      expect(panel.session().conversationId).not.toBe(A)
      await panel.run((s) => s.sendMessage({ text: 'hello' }))
      expect(sentModes()).toEqual([])
      connected.loading = false
      // Any render reads the list that has loaded now.
      await panel.run((s) => s.setMemoryEnabled(false))
      await panel.settle()
      expect(sentModes()).toEqual(['full'])
      expect(panel.session().accessMode).toBe('full')
      await panel.unmount()
    })
  })

  it('keeps a mode picked in an empty chat when another is picked elsewhere', async () => {
    const empty = await mountSession()
    await empty.run((s) => s.setAccessMode('manual'))
    saveChat(A, 'manual')
    const other = await openChat(A)
    await other.run((s) => s.setAccessMode('full'))
    await empty.settle()
    expect(empty.session().accessMode).toBe('manual')
    await empty.run((s) => s.sendMessage({ text: 'hello' }))
    expect(sentModes()).toEqual(['manual'])
    expect(empty.session().accessMode).toBe('manual')
    await empty.unmount()
    await other.unmount()
  })

  it('sends an empty chat without a pick in the mode it changes to', async () => {
    saveChat(A, 'full')
    const other = await openChat(A)
    await other.run((s) => s.setAccessMode('manual'))
    const empty = await mountSession()
    expect(empty.session().accessMode).toBe('manual')
    await other.run((s) => s.setAccessMode('full'))
    await empty.settle()
    expect(empty.session().accessMode).toBe('full')
    await empty.run((s) => s.sendMessage({ text: 'hello' }))
    expect(sentModes()).toEqual(['full'])
    expect(empty.session().accessMode).toBe('full')
    await empty.unmount()
    await other.unmount()
  })

  it('leaves nothing on disk in incognito', async () => {
    browserState.incognito = true
    const panel = await mountSession()
    await panel.run((s) => s.setAccessMode('manual'))
    await panel.run((s) => s.sendMessage({ text: 'hello' }))
    expect(sentModes()).toEqual(['manual'])
    expect(JSON.stringify(await chrome.storage.local.get())).toBe('{}')
    await panel.unmount()
  })
})

describe('a stricter mode set elsewhere after a looser pick here', () => {
  /** What both the view and the server are in, once all has settled. */
  async function settled(panel: Awaited<ReturnType<typeof openChat>>) {
    window.dispatchEvent(new window.Event('focus'))
    await panel.settle()
    const mode = panel.session().accessMode
    await panel.unmount()
    return [mode, modes.get(A)]
  }

  it('stays when another chat was opened before the pick was saved', async () => {
    saveChat(A, 'auto')
    saveChat(B, 'auto')
    const panel = await openChat(A)
    savingMs = 100
    await panel.run((s) => {
      void s.setAccessMode('full')
    })
    await panel.settle(20)
    await panel.run((s) => s.openConversation(B))
    await panel.settle(120)
    modes.set(A, 'manual')
    await panel.run((s) => s.openConversation(A))
    expect(await settled(panel)).toEqual(['manual', 'manual'])
  })

  it('stays when the server only answered the pick with an error', async () => {
    saveChat(A, 'auto')
    const panel = await openChat(A)
    refuseMode = true
    await panel.run((s) => s.setAccessMode('full'))
    refuseMode = false
    modes.set(A, 'manual')
    expect(await settled(panel)).toEqual(['manual', 'manual'])
  })

  for (const [mode, waitMs] of [
    ['manual', 100],
    // Only once the first save is given up: sending it twice could widen.
    ['full', 5_200],
  ] as const) {
    it(`does not keep a pick of ${mode} from a server that hung`, async () => {
      saveChat(A, 'auto')
      const panel = await openChat(A)
      modeHangs = (method) => method === 'PUT'
      await panel.run((s) => {
        void s.setAccessMode(mode)
      })
      await panel.settle()
      modeHangs = () => false
      window.dispatchEvent(new window.Event('focus'))
      await panel.settle(waitMs)
      expect(modes.get(A)).toBe(mode)
      expect(await settled(panel)).toEqual([mode, mode])
    }, 10_000)
  }

  for (const [name, change, end] of [
    ['stays', () => modes.set(A, 'manual'), 'manual'],
    // The server only got the message after the pick, and took its mode.
    ['is not taken from a message sent before', () => modes, 'full'],
  ] as const) {
    it(`${name} while the message is on its way`, async () => {
      saveChat(A, 'auto')
      const panel = await openChat(A)
      const pick = async () => {
        void panel.session().setAccessMode('full')
        await Bun.sleep(20)
        expect(modes.get(A)).toBe('full')
        change()
      }
      if (end === 'manual') beforeAnswer = pick
      else onTurn = pick
      await panel.run((s) => s.sendMessage({ text: 'hello' }))
      await panel.settle()
      expect(sentModes()).toEqual(['auto'])
      expect(await settled(panel)).toEqual([end, end])
    })
  }
})

describe('the access mode while Try again waits for a slow server', () => {
  /** Presses Try again in a chat; unless told, its state never comes. */
  async function waitingRetry(
    mode: Mode = 'full',
    stateMs = 60_000,
    isModeMissing = false,
  ) {
    saveChat(A, mode)
    const panel = await openChat(A)
    server.answer = () => ({ status: 500, error: 'boom' })
    await panel.run((s) => s.sendMessage({ text: 'send the mail' }))
    server.turns.length = 0
    server.answer = () => 'ok'
    server.delay = (request) => (request.endsWith('/state') ? stateMs : 0)
    if (isModeMissing) modeHangs = () => true
    let going: Promise<void> | undefined
    await panel.run((s) => {
      going = s.retryLastTurn()
    })
    await panel.settle(50)
    return { panel, sent: () => panel.run(() => going) }
  }

  it('sends a new chat in the mode it shows', async () => {
    const setup = await mountSession()
    await setup.run((s) => s.setAccessMode('manual'))
    await setup.unmount()
    const { panel, sent } = await waitingRetry()
    await panel.run((s) => s.resetConversation())
    expect(panel.session().accessMode).toBe('manual')
    await panel.run((s) => s.sendMessage({ text: 'new chat' }))
    await sent()
    expect(sentModes()).toEqual(['manual'])
    await panel.unmount()
  }, 10_000)

  for (const saving of ['is saved', 'cannot be saved']) {
    it(`uses a mode picked meanwhile that ${saving}`, async () => {
      const { panel, sent } = await waitingRetry()
      modeHangs = (method) => method === 'PUT' && saving !== 'is saved'
      await panel.run((s) => {
        void s.setAccessMode('manual')
      })
      const start = Date.now()
      await sent()
      expect(Date.now() - start).toBeLessThan(4_000)
      expect(sentModes()).toEqual(['manual'])
      expect(panel.session().accessMode).toBe('manual')
      await panel.unmount()
    }, 10_000)
  }

  for (const [when, stateMs] of [
    ['before the time is up', 300],
    ['when the time is up', 60_000],
  ] as const) {
    it(`uses a looser mode picked here meanwhile, ${when}`, async () => {
      const { panel, sent } = await waitingRetry('manual', stateMs)
      await panel.run((s) => {
        void s.setAccessMode('full')
      })
      await sent()
      await panel.settle()
      expect(sentModes()).toEqual(['full'])
      expect(modes.get(A)).toBe('full')
      expect(panel.session().accessMode).toBe('full')
      await panel.unmount()
    }, 10_000)
  }

  for (const isSaving of [false, true]) {
    const when = isSaving ? ', looked at while the pick is saved' : ''
    it(`keeps a stricter mode set elsewhere after a pick here${when}`, async () => {
      const { panel, sent } = await waitingRetry('auto', 300)
      savingMs = isSaving ? 100 : 0
      await panel.run((s) => {
        void s.setAccessMode('full')
      })
      await panel.settle(20)
      expect(modes.get(A)).toBe('full')
      modes.set(A, 'manual')
      if (isSaving) window.dispatchEvent(new window.Event('focus'))
      let ranIn: Mode | null | undefined
      beforeAnswer = async () => {
        ranIn = modes.get(A)
      }
      await sent()
      await panel.settle()
      expect(ranIn).toBe('manual')
      expect(modes.get(A)).toBe('manual')
      expect(panel.session().accessMode).toBe('manual')
      await panel.unmount()
    }, 10_000)
  }

  it('uses a looser mode picked in another window meanwhile', async () => {
    const { panel, sent } = await waitingRetry('manual', 300)
    modes.set(A, 'full')
    window.dispatchEvent(new window.Event('focus'))
    await sent()
    expect(sentModes()).toEqual(['full'])
    expect(modes.get(A)).toBe('full')
    await panel.unmount()
  })

  it('leaves the error when stopped while only the mode is missing', async () => {
    const { panel, sent } = await waitingRetry('full', 0, true)
    await panel.run((s) => s.stop())
    await sent()
    expect(server.turns).toHaveLength(0)
    expect(panel.session().chatError).toBeDefined()
    modeHangs = () => false
    await panel.run((s) => s.retryLastTurn())
    expect(sentModes()).toEqual(['full'])
    await panel.unmount()
  }, 10_000)

  it('waits once for the state and the mode together', async () => {
    modeHangs = () => true
    const { panel, sent } = await waitingRetry()
    const start = Date.now()
    await sent()
    expect(Date.now() - start).toBeLessThan(4_000)
    expect(server.turns).toHaveLength(1)
    await panel.unmount()
  }, 20_000)
})

describe('a panel reopened on its remembered chat', () => {
  beforeEach(async () => {
    await conversationPanelSelectionsStorage.setValue({ 7: A })
  })

  const turnsWith = (text: string) =>
    server.turns
      .filter((turn) => turn.message === text)
      .map((turn) => [
        turn.conversationId,
        turn.message,
        (turn as { accessMode?: string }).accessMode,
      ])

  for (const mode of ['manual', 'auto'] as const) {
    it(`sends a message typed while loading to the remembered chat in ${mode}`, async () => {
      saveChat(A, mode)
      ;(server.saved.get(A) as Record<string, unknown>).accessMode = mode
      connected.loading = true
      const panel = await mountSession()
      expect(panel.session().isRestoringConversation).toBe(true)
      const accepted = panel.session().sendMessage({ text: 'hello' })
      expect(accepted).toBe(true)
      expect(turnsWith('hello')).toEqual([])
      connected.loading = false
      await panel.run((s) => s.setMemoryEnabled(false))
      await panel.settle(300)
      expect(turnsWith('hello')).toEqual([[A, 'hello', mode]])
      expect(panel.session().conversationId).toBe(A)
      expect(panel.session().accessMode).toBe(mode)
      await panel.unmount()
    })
  }

  it('waits for a late mode answer without widening the remembered chat', async () => {
    saveChat(A, 'manual')
    ;(server.saved.get(A) as Record<string, unknown>).accessMode = 'manual'
    server.delay = (request) => (request.endsWith('/access-mode') ? 150 : 0)
    connected.loading = true
    const panel = await mountSession()
    expect(panel.session().sendMessage({ text: 'hello' })).toBe(true)
    connected.loading = false
    await panel.run((s) => s.setMemoryEnabled(false))
    await panel.settle(600)
    expect(turnsWith('hello')).toEqual([[A, 'hello', 'manual']])
    await panel.unmount()
  }, 10_000)

  it('sends the remembered chat mode when the mode cannot be read', async () => {
    saveChat(A, 'manual')
    ;(server.saved.get(A) as Record<string, unknown>).accessMode = 'manual'
    refuseMode = true
    connected.loading = true
    const panel = await mountSession()
    expect(panel.session().sendMessage({ text: 'hello' })).toBe(true)
    connected.loading = false
    await panel.run((s) => s.setMemoryEnabled(false))
    await panel.settle(400)
    expect(turnsWith('hello')).toEqual([[A, 'hello', 'manual']])
    expect(panel.session().conversationId).toBe(A)
    await panel.unmount()
  })

  it('keeps a message sent right after switching to a new chat with that new chat', async () => {
    saveChat(A, 'manual')
    ;(server.saved.get(A) as Record<string, unknown>).accessMode = 'manual'
    connected.loading = true
    const panel = await mountSession()
    expect(panel.session().isRestoringConversation).toBe(true)
    await panel.run((s) => {
      s.resetConversation()
      s.sendMessage({ text: 'to new' })
    })
    const newId = panel.session().conversationId
    expect(newId).not.toBe(A)
    connected.loading = false
    await panel.run((s) => s.setMemoryEnabled(false))
    await panel.settle(400)
    expect(turnsWith('to new')).toEqual([[newId, 'to new', 'full']])
    await panel.unmount()
  })

  it('drops a held message when the remembered chat cannot be restored', async () => {
    connected.loading = true
    const panel = await mountSession()
    expect(panel.session().sendMessage({ text: 'held' })).toBe(true)
    connected.loading = false
    await panel.run((s) => s.setMemoryEnabled(false))
    await panel.settle(300)
    expect(turnsWith('held')).toEqual([])

    saveChat(A, 'manual')
    ;(server.saved.get(A) as Record<string, unknown>).accessMode = 'manual'
    await panel.run((s) => s.openConversation(A))
    await panel.settle(300)
    expect(turnsWith('held')).toEqual([])
    await panel.unmount()
  })

  it('keeps a local pick when reopening a chat whose saved mode is stricter', async () => {
    saveChat(A, 'manual')
    ;(server.saved.get(A) as Record<string, unknown>).accessMode = 'manual'
    saveChat(B, 'full')
    ;(server.saved.get(B) as Record<string, unknown>).accessMode = 'full'
    const panel = await openChat(A)
    refuseMode = true
    await panel.run((s) => s.setAccessMode('full'))
    refuseMode = false
    await panel.run((s) => s.openConversation(B))
    await panel.settle()
    await panel.run((s) => s.openConversation(A))
    await panel.settle()
    expect(panel.session().accessMode).toBe('full')
    await panel.run((s) => s.sendMessage({ text: 'hello' }))
    await panel.settle()
    expect(turnsWith('hello')).toEqual([[A, 'hello', 'full']])
    await panel.unmount()
  })

  it('sends a message typed in a new chat after switching before loading ends', async () => {
    saveChat(A, 'manual')
    ;(server.saved.get(A) as Record<string, unknown>).accessMode = 'manual'
    connected.loading = true
    const panel = await mountSession()
    await panel.run((s) => s.resetConversation())
    const newId = panel.session().conversationId
    expect(newId).not.toBe(A)
    expect(panel.session().sendMessage({ text: 'new one' })).toBe(true)
    connected.loading = false
    await panel.run((s) => s.setMemoryEnabled(false))
    await panel.settle(400)
    expect(turnsWith('new one')).toEqual([[newId, 'new one', 'full']])
    await panel.unmount()
  })
})
