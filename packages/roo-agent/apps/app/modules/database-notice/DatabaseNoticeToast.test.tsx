import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import type { DatabaseNotice } from '@roo/shared/types/database-notice'
import { parseHTML } from 'linkedom'

const dom = parseHTML('<!doctype html><html><body></body></html>')
let frames = new Map<number, () => void>()
let lastFrame = 0
Object.assign(globalThis, {
  window: Object.assign(dom.window, {
    event: undefined,
    matchMedia: () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }),
    getSelection: () => null,
    getComputedStyle: () => ({ direction: 'ltr' }),
  }),
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  HTMLIFrameElement: dom.HTMLIFrameElement ?? class {},
  Node: dom.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (run: () => void) => {
    lastFrame += 1
    frames.set(lastFrame, run)
    return lastFrame
  },
  cancelAnimationFrame: (id: number) => frames.delete(id),
})
dom.HTMLElement.prototype.getBoundingClientRect = () =>
  ({ height: 80, width: 300 }) as DOMRect

/** What this page told the other open Roo pages. */
let told: unknown[] = []
Object.assign(globalThis, {
  BroadcastChannel: class {
    postMessage(message: unknown) {
      told.push(message)
    }
    addEventListener() {}
    removeEventListener() {}
  },
})
mock.module('@/modules/browser/agent-server-url.hooks', () => ({
  useAgentServerUrl: () => ({ baseUrl: 'http://roo' }),
}))
let mode = 'light'
mock.module('@/components/theme-provider', () => ({
  useTheme: () => ({ theme: 'system', mode, setTheme: () => {} }),
}))

const { act, createElement, Fragment } = await import('react')
const { createRoot } = await import('react-dom/client')
const { QueryClient, QueryClientProvider } = await import(
  '@tanstack/react-query'
)
const { toast } = await import('sonner')
const { Toaster } = await import('@/components/ui/sonner')
const { DatabaseNoticeToast } = await import('./DatabaseNoticeToast')
const { DATABASE_NOTICE_QUERY_KEYS } = await import('./database-notice')

const notice: DatabaseNotice = {
  kind: 'replaced',
  id: 'a',
  keptFile: '/data/roo-damaged-2026-12-26-014530.sqlite',
  chats: 12,
  cutShort: 0,
  complete: true,
}

/** What the server has to tell, the answers it still owes, and what was closed. */
let stored: DatabaseNotice | null
let answers: (() => void)[]
let closed: string[]
let client: InstanceType<typeof QueryClient>
let root: ReturnType<typeof createRoot>
const realFetch = globalThis.fetch

/** Several turns, not one longer wait: each step only starts the next one. */
const settle = () =>
  act(async () => {
    for (let turn = 0; turn < 10; turn += 1) {
      await new Promise((done) => setTimeout(done, 1))
    }
  })
const frame = async () => {
  const due = [...frames.values()]
  frames = new Map()
  await act(async () => {
    for (const run of due) run()
  })
  await settle()
}
const answer = async () => {
  for (const each of answers.splice(0)) each()
  await settle()
}
const message = () =>
  document.querySelector('[data-sonner-toast]:not([data-removed="true"])')

const isShown = () => Boolean(message())

async function open() {
  await act(async () =>
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(
          Fragment,
          null,
          createElement(Toaster),
          createElement(DatabaseNoticeToast),
        ),
      ),
    ),
  )
  await settle()
}

beforeEach(() => {
  stored = notice
  answers = []
  closed = []
  told = []
  frames = new Map()
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  globalThis.fetch = mock((url: string, init?: RequestInit) => {
    if (init?.method === 'DELETE') {
      const id = url.split('/').pop() as string
      closed.push(id)
      if (stored?.id === id) stored = null
      return Promise.resolve(Response.json({ notice: stored }))
    }
    return new Promise<Response>((done) =>
      answers.push(() => done(Response.json({ notice: stored }))),
    )
  }) as unknown as typeof fetch
  const container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  // Sonner shows what is still open again on the next page.
  toast.dismiss()
  client.clear()
  globalThis.fetch = realFetch
  document.body.replaceChildren()
})

describe('DatabaseNoticeToast', () => {
  it.each([0, 1, 2, 3])(
    'stays when the answer comes %i frames after the page opened',
    async (framesBefore) => {
      await open()
      for (let i = 0; i < framesBefore; i++) await frame()
      await answer()
      for (let i = 0; i < 4; i++) await frame()
      expect(message()?.textContent ?? '').toContain('brought over 12 chats')
      expect(closed).toEqual([])
    },
  )

  it('stays at the top away from the message field', async () => {
    await open()
    await answer()
    await frame()
    expect(message()?.getAttribute('data-y-position')).toBe('top')
    expect(message()?.getAttribute('data-x-position')).toBe('center')
  })

  it('does not show a cached message before the server confirms it', async () => {
    stored = null
    await open()
    // The page's cache is read from disk after the page is there.
    await act(async () => {
      client.setQueryData(['database-notice', 'http://roo'], notice, {
        updatedAt: Date.now() - 60_000,
      })
    })
    await settle()
    expect(isShown()).toBe(false)
    await answer()
    await frame()
    expect(isShown()).toBe(false)
  })

  it('goes away when it was closed in another page', async () => {
    await open()
    await answer()
    await frame()
    expect(isShown()).toBe(true)
    stored = null
    await act(async () => void client.invalidateQueries())
    await answer()
    for (let i = 0; i < 4; i++) await frame()
    expect(isShown()).toBe(false)
  })

  it('tells about a damaged chat as soon as it was opened', async () => {
    stored = null
    await open()
    await answer()
    // The server noticed it while it read the chat.
    stored = { kind: 'chat', id: 'b', keptFile: '/data/roo-damaged-chat.txt' }
    await act(
      async () =>
        void client.invalidateQueries({
          queryKey: DATABASE_NOTICE_QUERY_KEYS.all,
        }),
    )
    await answer()
    await frame()
    const text = message()?.textContent ?? ''
    expect(text).toContain('Part of a chat was damaged')
    expect(text).toContain('The old text is kept here:/data/roo-damaged-chat')
  })

  it('is told once: closing it tells the server and the other pages', async () => {
    await open()
    await answer()
    await frame()
    const button = document.querySelector('[data-close-button]') as Element
    const key = Object.keys(button).find((k) => k.startsWith('__reactProps$'))
    await act(async () =>
      (button as unknown as Record<string, { onClick(): void }>)[
        key as string
      ]?.onClick(),
    )
    await settle()
    expect(closed).toEqual(['a'])
    expect(stored).toBeNull()
    expect(told).toEqual([{ keys: [['database-notice', 'http://roo']] }])
  })

  it('has the mode on screen, also when Roo is set to System', async () => {
    for (mode of ['dark', 'light']) {
      await open()
      await answer()
      await frame()
      expect(
        document
          .querySelector('[data-sonner-toaster]')
          ?.getAttribute('data-sonner-theme'),
      ).toBe(mode)
    }
  })
})
