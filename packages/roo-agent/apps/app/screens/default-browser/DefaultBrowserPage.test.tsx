import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { parseHTML } from 'linkedom'
import { act, createElement } from 'react'

const dom = parseHTML('<!doctype html><html><body></body></html>')
Object.assign(globalThis, {
  window: Object.assign(dom.window, { event: undefined }),
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  HTMLIFrameElement: dom.HTMLIFrameElement ?? class {},
  Node: dom.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
})

mock.module('@/modules/browser/agent-server-url.hooks', () => ({
  useAgentServerUrl: () => ({
    baseUrl: 'http://127.0.0.1:1',
    isLoading: false,
    error: null,
  }),
}))

let status: Record<string, unknown> | null = {
  supported: true,
  isDefault: false,
  currentBrowser: 'Safari',
  method: 'system-prompt',
}
let serverUp = true
let gets = 0

globalThis.fetch = (async (input: string, init?: RequestInit) => {
  const url = new URL(input)
  if (url.pathname === '/default-browser' && init?.method === 'POST') {
    return Response.json({ outcome: 'asked' })
  }
  if (!serverUp) throw new Error('Failed to fetch')
  gets++
  return Response.json(status)
}) as unknown as typeof fetch

const { QueryClient, QueryClientProvider } = await import(
  '@tanstack/react-query'
)
const { createRoot } = await import('react-dom/client')
const { DefaultBrowserPage } = await import('./DefaultBrowserPage')

let unmount = async () => {}
const text = () => dom.document.body.textContent ?? ''
const button = (label: string) =>
  [...dom.document.querySelectorAll('button')].find((item) =>
    item.textContent?.includes(label),
  )

async function until(what: string, check: () => boolean, ms = 1000) {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (check()) return
    await act(() => Bun.sleep(20))
  }
  throw new Error(`No ${what} in: ${text()}`)
}

async function focus() {
  await act(async () => {
    dom.window.dispatchEvent(new dom.window.Event('focus'))
  })
}

beforeEach(async () => {
  status = {
    supported: true,
    isDefault: false,
    currentBrowser: 'Safari',
    method: 'system-prompt',
  }
  serverUp = true
  gets = 0
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const root = createRoot(container as unknown as Element)
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  await act(async () =>
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(DefaultBrowserPage),
      ),
    ),
  )
  unmount = async () => {
    await act(async () => root.unmount())
    client.clear()
    container.remove()
  }
})

afterEach(() => unmount())

describe('DefaultBrowserPage', () => {
  it('stops saying macOS is asking after Roo became default and was switched back', async () => {
    await until('Safari', () => text().includes('Safari is your default'))
    await act(async () => {
      button('Make Roo the default browser')?.dispatchEvent(
        new dom.window.Event('click', { bubbles: true }),
      )
    })
    await until('asking hint', () => text().includes('macOS is asking'))

    status = {
      supported: true,
      isDefault: true,
      currentBrowser: 'Roo',
      method: 'system-prompt',
    }
    await focus()
    await until('Roo default', () => text().includes('Roo is your default'))
    expect(text()).not.toContain('macOS is asking')

    status = {
      supported: true,
      isDefault: false,
      currentBrowser: 'Safari',
      method: 'system-prompt',
    }
    await focus()
    await until('Safari again', () =>
      text().includes('Safari is your default browser now.'),
    )
    expect(text()).not.toContain('macOS is asking')
  })

  it('stops saying Checking… after a failed load and recovers by itself', async () => {
    await unmount()
    serverUp = false
    status = null
    const container = dom.document.createElement('div')
    dom.document.body.appendChild(container)
    const root = createRoot(container as unknown as Element)
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    await act(async () =>
      root.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(DefaultBrowserPage),
        ),
      ),
    )
    unmount = async () => {
      await act(async () => root.unmount())
      client.clear()
      container.remove()
    }
    await until('error', () => text().includes('Failed to fetch'))
    expect(text()).not.toContain('Checking…')

    status = {
      supported: true,
      isDefault: false,
      currentBrowser: 'Safari',
      method: 'system-prompt',
    }
    serverUp = true
    const before = gets
    await until(
      'recovered',
      () =>
        gets > before && text().includes('Safari is your default browser now.'),
      6000,
    )
  })
})
