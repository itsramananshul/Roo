/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Where the transcript scrolls when the user sends while reading further up,
 * and that it stays put or keeps following when the space around it changes.
 * The real provider, transcript and scroll library run over a DOM whose
 * layout is simulated: `layout` holds the heights a browser would compute.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import type { UIMessage } from 'ai'
import { parseHTML } from 'linkedom'
import type { Root } from 'react-dom/client'

const layout = { content: 0, viewport: 500, scrollTop: 0, reportsFirst: false }
type Resized = (entries: { contentRect: { height: number } }[]) => void
const observed = new Map<Resized, { element: Element; height?: number }>()

const dom = parseHTML('<!doctype html><html><body></body></html>')
const storageArea = {
  get: async () => ({}),
  set: async () => {},
  onChanged: { addListener: () => {}, removeListener: () => {} },
}
const extensionApis = {
  runtime: { id: 'roo' },
  storage: { local: storageArea, session: storageArea },
}
Object.assign(globalThis, {
  window: Object.assign(dom.window, { event: undefined }),
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  HTMLIFrameElement: dom.HTMLIFrameElement ?? class {},
  Node: dom.Node,
  chrome: extensionApis,
  browser: extensionApis,
  IS_REACT_ACT_ENVIRONMENT: true,
  getComputedStyle: () => ({ overflow: 'auto', scrollBehavior: 'auto' }),
  matchMedia: () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }),
  requestAnimationFrame: (callback: (time: number) => void) =>
    setTimeout(() => callback(performance.now()), 1),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  ResizeObserver: class {
    constructor(private callback: Resized) {}
    observe(element: Element) {
      observed.set(this.callback, { element })
    }
    disconnect() {
      observed.delete(this.callback)
    }
  },
})

const bottom = () => Math.max(0, layout.content - layout.viewport)

function scroller(): HTMLElement {
  const element = document.querySelector<HTMLElement>('[role="log"] > div')
  if (!element) throw new Error('The transcript is not mounted')
  return element
}

/**
 * Like a browser: moves at once and reports it a moment later, usually after
 * the size observers have run. When a script asks for a size in between, the
 * report comes first.
 */
function scrollTo(value: number) {
  const next = Math.max(0, Math.min(value, bottom()))
  if (next === layout.scrollTop) return
  layout.scrollTop = next
  const element = scroller()
  const report = () => element.dispatchEvent(new dom.window.Event('scroll'))
  if (layout.reportsFirst) report()
  else setTimeout(report, 0)
}

/** Lays out again: no scrolling past the end, then the size observers run. */
function relayout() {
  scrollTo(layout.scrollTop)
  for (const [callback, last] of observed) {
    const height =
      last.element === scroller() ? layout.viewport : layout.content
    if (height === last.height) continue
    last.height = height
    callback([{ contentRect: { height } }])
  }
}

Object.defineProperties(dom.HTMLElement.prototype, {
  clientHeight: { get: () => layout.viewport },
  scrollHeight: { get: () => layout.content },
  scrollTop: { get: () => layout.scrollTop, set: scrollTo },
})

/** What the chat session answers; each test decides what is accepted. */
const session = {
  conversationId: 'c',
  status: 'ready',
  accepts: true,
  sendMessage: () => session.accepts,
  steerMessage: () => session.accepts,
  retryLastTurn: async () => {},
  resumeGoal: async () => session.accepts,
}

mock.module('@/modules/chat/chat-session.hooks', () => ({
  useChatSession: () => ({ ...session }),
}))
mock.module('@/modules/mcp/sync-remote-integrations.hooks', () => ({
  useSyncRemoteIntegrations: () => ({ hasSynced: true }),
}))
mock.module('./SteerQueueBubbles', () => ({ SteerQueueBubbles: () => null }))
mock.module('./BranchedFromLink', () => ({ BranchedFromLink: () => null }))
mock.module('./ChatMessageActions', () => ({ ChatMessageActions: () => null }))
mock.module('./MessagePreviews', () => ({
  LOCAL_FILE_MARKDOWN_COMPONENTS: {},
  MessagePreviews: () => null,
}))
mock.module('./MessageBranchActions', () => ({
  UserMessageActions: () => null,
}))

const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { ChatSessionProvider, useChatSessionContext } = await import(
  '@/modules/chat/chat-session-context'
)
const { ChatMessages } = await import('./ChatMessages')

type Session = ReturnType<typeof useChatSessionContext>

let root: Root
let shown: Session
let messages: UIMessage[]

function message(id: string, role: UIMessage['role']): UIMessage {
  return { id, role, parts: [{ type: 'text', text: id }] }
}

function Transcript() {
  shown = useChatSessionContext()
  return createElement(ChatMessages, {
    messages,
    status: 'ready',
    showJtbdPopup: false,
    showDontShowAgain: false,
    onTakeSurvey: () => {},
    onDismissJtbdPopup: () => {},
  })
}

async function render() {
  await act(async () => {
    root.render(
      createElement(
        ChatSessionProvider,
        null,
        // A new element each time, so new messages reach the transcript.
        createElement(Transcript),
      ),
    )
  })
}

/** Lets timers and animation frames run; any scrolling shows by then. */
async function settle(ms = 200) {
  await act(async () => {
    await Bun.sleep(ms)
  })
}

/** The transcript grows by `height`, as when a reply or picture arrives. */
async function grow(height: number) {
  layout.content += height
  relayout()
  await settle()
}

/** Something below the transcript grows by `height`, or goes away. */
async function takeFromBelow(height: number) {
  layout.viewport -= height
  relayout()
  await settle()
}

/** The user turns the wheel: the browser reports that, then the scroll. */
async function scrollUpTo(position: number) {
  const wheel = Object.assign(new dom.window.Event('wheel'), { deltaY: -100 })
  scroller().dispatchEvent(wheel)
  scrollTo(position)
  await settle(20)
}

async function scrollDownToTheEnd() {
  scrollTo(bottom())
  await settle(20)
}

/** The scroll is a spring that slows down over its last pixels. */
async function reachesBottom(): Promise<boolean> {
  for (let tries = 0; tries < 30; tries++) {
    if (bottom() - layout.scrollTop <= 5) return true
    await settle(100)
  }
  return false
}

beforeEach(async () => {
  Object.assign(layout, {
    content: 0,
    viewport: 500,
    scrollTop: 0,
    reportsFirst: false,
  })
  Object.assign(session, { accepts: true, status: 'ready' })
  messages = [message('question', 'user'), message('answer', 'assistant')]
  const container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await render()
  await grow(5_000)
  expect(await reachesBottom()).toBe(true)
  await scrollUpTo(1_000)
  expect(layout.scrollTop).toBe(1_000)
})

afterEach(async () => {
  await act(async () => root.unmount())
  document.body.innerHTML = ''
})

const sends: [string, () => unknown][] = [
  ['a message', () => shown.sendMessage({ text: 'next' })],
  [
    'a message added while the agent works',
    () => shown.steerMessage({ text: 'next' }),
  ],
  ['Try again', () => shown.retryLastTurn()],
  ['a resumed goal', () => shown.resumeGoal()],
]

describe('sending while scrolled up', () => {
  it.each(sends)('goes down for %s and follows the reply', async (_, send) => {
    await act(async () => {
      await send()
    })
    messages = [...messages, message('next', 'user')]
    await render()
    await grow(80)
    expect(await reachesBottom()).toBe(true)

    // The reply, then a picture that loads late.
    await grow(900)
    expect(await reachesBottom()).toBe(true)
    await grow(400)
    expect(await reachesBottom()).toBe(true)
  })

  it('stops following when the user scrolls up again', async () => {
    await act(async () => {
      shown.sendMessage({ text: 'next' })
    })
    await settle()
    expect(await reachesBottom()).toBe(true)
    await scrollUpTo(2_000)
    await grow(900)
    expect(layout.scrollTop).toBe(2_000)
  })

  it('stays put when the send was refused', async () => {
    session.accepts = false
    await act(async () => {
      shown.sendMessage({ text: 'next' })
      shown.steerMessage({ text: 'next' })
      await shown.resumeGoal()
    })
    await settle()
    expect(layout.scrollTop).toBe(1_000)
  })
})

describe('sending a long draft while scrolled up a little', () => {
  // The message box shrinks as it empties, by more than is left to scroll.
  const empty = () => {
    layout.viewport += 200
    relayout()
  }
  const send = () => shown.sendMessage({ text: 'next' })

  it.each([
    ['before', () => [empty(), send()]],
    ['after', () => [send(), setTimeout(empty, 0)]],
  ])('follows the reply when the box shrinks %s that', async (_, submit) => {
    await takeFromBelow(200)
    await scrollDownToTheEnd()
    await scrollUpTo(bottom() - 100)
    await act(async () => {
      submit()
    })
    await settle()
    await grow(900)
    expect(await reachesBottom()).toBe(true)
  })
})

describe('reading further up without sending', () => {
  it('stays put when a reply or a message from Up next arrives', async () => {
    messages = [
      ...messages,
      message('delivered from Up next', 'user'),
      message('reply', 'assistant'),
    ]
    await render()
    await grow(900)
    expect(layout.scrollTop).toBe(1_000)
  })
})

describe('the space for the transcript changes', () => {
  // The goal bar, the "Up next" card, an error note, a taller message box.
  it.each([42, 200])(
    'shows the last lines when it loses %i px',
    async (height) => {
      await scrollDownToTheEnd()
      await takeFromBelow(height)
      expect(bottom() - layout.scrollTop).toBeLessThanOrEqual(1)
    },
  )

  it.each([
    [42, 'after'],
    [200, 'after'],
    [42, 'before'],
  ])(
    'keeps following when it gains %i px, seen %s the scroll',
    async (height, seen) => {
      await scrollDownToTheEnd()
      layout.reportsFirst = seen === 'after'
      await takeFromBelow(-height)
      await grow(900)
      expect(await reachesBottom()).toBe(true)
    },
  )

  it('leaves the text alone for someone reading further up', async () => {
    await takeFromBelow(200)
    expect(layout.scrollTop).toBe(1_000)
    await takeFromBelow(-200)
    await grow(900)
    expect(layout.scrollTop).toBe(1_000)
  })
})
