import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  mock,
} from 'bun:test'
import { parseHTML } from 'linkedom'
import type { GlowMessage } from './GlowMessage'

/** How often the page's script asked to stop the agent. */
let stops = 0
mock.module('@/lib/messaging/runtime/runtimeMessages', () => ({
  RuntimeMessageType: {
    stopAgent: 'runtime.stopAgent',
    getWorkingConversation: 'runtime.getWorkingConversation',
  },
  // The background has nothing to say: only pushes light the page.
  sendRuntimeMessage: async (type: string) => {
    if (type === 'runtime.stopAgent') stops += 1
    return {}
  },
}))
mock.module('canvas-confetti', () => ({ default: () => undefined }))

type Push = (message: GlowMessage, sender: unknown, reply: () => void) => void

const scope = globalThis as unknown as Record<string, unknown>
let script: { main: () => void }
let push: Push

beforeAll(async () => {
  scope.defineContentScript = (definition: unknown) => definition
  script = (await import('./index')).default as unknown as typeof script
})

// Other test files share this process: leave no page globals behind.
afterAll(() => {
  for (const name of [
    'defineContentScript',
    'document',
    'window',
    'location',
    'browser',
  ]) {
    delete scope[name]
  }
})

/** A page at document_start: the parser has not made <body> yet. */
function loadingPage() {
  const { document, window } = parseHTML('<html><head></head></html>')
  // linkedom makes a <body> on first read; a loading page has none yet.
  let body: HTMLElement | null = null
  Object.defineProperty(document, 'body', { get: () => body })
  scope.document = document
  scope.window = window
  scope.location = { href: 'https://shop.example/' }
  scope.browser = {
    runtime: {
      onMessage: {
        addListener: (listener: Push) => {
          push = listener
        },
      },
    },
  }
  const setInterval = globalThis.setInterval
  scope.setInterval = () => 0
  try {
    script.main()
  } finally {
    scope.setInterval = setInterval
  }
  return {
    send: (isActive: boolean) =>
      push({ conversationId: 'chat', isActive }, {}, () => undefined),
    finishParsing: () => {
      body = document.createElement('body')
      document.documentElement.appendChild(body)
      document.dispatchEvent(new window.Event('DOMContentLoaded'))
    },
    overlays: () => document.querySelectorAll('#roo-glow-overlay').length,
    styles: () => document.getElementById('roo-glow-styles')?.textContent ?? '',
    clickStop: (isTrusted: boolean) => {
      const click = new window.Event('click')
      Object.defineProperty(click, 'isTrusted', { value: isTrusted })
      document.getElementById('roo-glow-stop-btn')?.dispatchEvent(click)
    },
  }
}

describe('glow overlay on a page still loading', () => {
  beforeEach(() => {
    // Leave no overlay pending from the previous page.
    push?.({ conversationId: 'chat', isActive: false }, {}, () => undefined)
  })

  it('adds one overlay when the page is lit twice before it has a body', () => {
    const page = loadingPage()
    page.send(true)
    page.send(true)

    page.finishParsing()

    expect(page.overlays()).toBe(1)
  })

  it('adds no overlay when the run ends before the page has a body', () => {
    const page = loadingPage()
    page.send(true)
    page.send(false)

    page.finishParsing()

    expect(page.overlays()).toBe(0)
  })

  it('still lights a page that gets its body later', () => {
    const page = loadingPage()
    page.send(true)

    page.finishParsing()

    expect(page.overlays()).toBe(1)
  })
})

it('hides the glow overlay and stop button when printing', () => {
  const page = loadingPage()
  page.send(true)
  page.finishParsing()

  const css = page.styles()
  expect(css).toMatch(
    /@media print\s*\{[\s\S]*#roo-glow-overlay[\s\S]*display:\s*none\s*!important/,
  )
  expect(css).toMatch(
    /@media print\s*\{[\s\S]*#roo-glow-stop-btn[\s\S]*display:\s*none\s*!important/,
  )
})

it('stops the agent for the user, not for a click the page makes up', () => {
  const page = loadingPage()
  page.send(true)
  page.finishParsing()

  stops = 0
  page.clickStop(false)
  expect(stops).toBe(0)
  page.clickStop(true)
  expect(stops).toBe(1)
})
