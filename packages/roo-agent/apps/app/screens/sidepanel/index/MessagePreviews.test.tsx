import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import type { UIMessage } from 'ai'
import { parseHTML } from 'linkedom'

const dom = parseHTML('<!doctype html><html><body></body></html>')
Object.assign(globalThis, {
  window: dom.window,
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  HTMLIFrameElement: dom.HTMLIFrameElement ?? class {},
  Node: dom.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
})

const baseUrl = 'http://127.0.0.1:9999'
mock.module('@/modules/chat/chat-platform-queries', () => ({
  CHAT_PLATFORM_QUERY_KEYS: {
    filePreview: (url: string) => ['file-preview', url],
  },
  useAgentBaseUrl: () => baseUrl,
}))

const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { MessagePreviews } = await import('./MessagePreviews')

let root: ReturnType<typeof createRoot> | undefined
const originalFetch = globalThis.fetch

beforeEach(() => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  globalThis.fetch = originalFetch
  if (root) await act(async () => root?.unmount())
  root = undefined
  document.body.replaceChildren()
})

describe('MessagePreviews PDFs', () => {
  it('shows Preview unavailable when a local PDF cannot be loaded', async () => {
    const calls: string[] = []
    globalThis.fetch = (async (url: string | URL | Request) => {
      calls.push(String(url))
      return new Response(JSON.stringify({ error: 'File not found' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })
    }) as unknown as typeof fetch
    const message = {
      id: 'm1',
      role: 'assistant',
      parts: [{ type: 'text', text: 'Saved /tmp/gone.pdf' }],
    } as unknown as UIMessage
    await act(async () => {
      root?.render(
        createElement(MessagePreviews, {
          message,
          text: 'Saved /tmp/gone.pdf',
        }),
      )
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(calls.some((url) => url.includes('/files/raw'))).toBe(true)
    const html = document.body.innerHTML
    expect(html).toContain('Preview unavailable')
    expect(html).not.toContain('<iframe')
  })
})
