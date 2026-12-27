import { afterEach, expect, it, mock } from 'bun:test'
import { parseHTML } from 'linkedom'
import type { ReactElement } from 'react'

const dom = parseHTML('<!doctype html><html><body></body></html>')
Object.assign(globalThis, {
  window: Object.assign(dom.window, {
    event: undefined,
    getSelection: () => null,
    getComputedStyle: () => ({ direction: 'ltr' }),
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  }),
  document: dom.document,
  getSelection: () => null,
  requestAnimationFrame: (run: () => void) => setTimeout(run, 0),
  cancelAnimationFrame: clearTimeout,
  MutationObserver: class {
    observe() {}
    disconnect() {}
    takeRecords() {
      return []
    }
  },
  HTMLElement: dom.HTMLElement,
  HTMLIFrameElement: dom.HTMLIFrameElement ?? class {},
  Element: dom.Element,
  Node: dom.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
})

const BASE = 'http://127.0.0.1:9100'
const queries = await import('@/modules/chat/chat-platform-queries')
mock.module('@/modules/chat/chat-platform-queries', () => ({
  ...queries,
  useAgentBaseUrl: () => BASE,
}))

const { act, createElement } = await import('react')
const { dehydrate, QueryClient, QueryClientProvider } = await import(
  '@tanstack/react-query'
)
const { createQueryClient } = await import('@/lib/query/query-client')
const { createRoot } = await import('react-dom/client')
const { MessageResponse } = await import('@/components/ai-elements/message')
const { rawFileUrl } = await import('@/modules/chat/message-previews')
const { LOCAL_FILE_MARKDOWN_COMPONENTS, MessagePreviews } = await import(
  './MessagePreviews'
)

const originalFetch = globalThis.fetch
type Answer = { status: number; body?: unknown }

function serve(answer: (url: string) => Answer) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url
    const { status, body } = answer(url)
    if (status === 200) return new Response('ok', { status })
    return new Response(JSON.stringify(body ?? {}), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  }) as unknown as typeof fetch
}

const REFUSED = {
  status: 403,
  body: { error: 'Only files in the agent output folder can be opened' },
}

const settle = () => act(async () => void (await Bun.sleep(20)))

let root: ReturnType<typeof createRoot> | undefined
let container: HTMLElement | undefined

async function render(
  element: ReactElement,
  client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  }),
) {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () =>
    root?.render(createElement(QueryClientProvider, { client }, element)),
  )
  return container
}

afterEach(async () => {
  if (root) await act(async () => root?.unmount())
  root = undefined
  container?.remove()
  container = undefined
  globalThis.fetch = originalFetch
})

function assistant(text: string) {
  return {
    id: 'm',
    role: 'assistant' as const,
    parts: [{ type: 'text' as const, text }],
  }
}

it('does not save a local file check to the cache on disk', async () => {
  serve(() => ({ status: 200 }))
  const client = createQueryClient()
  const text = 'Saved /Users/me/out/report.pdf'
  const el = await render(
    createElement(MessagePreviews, { message: assistant(text), text }),
    client,
  )
  await settle()
  expect(el.textContent).toContain('report.pdf')
  expect(JSON.stringify(dehydrate(client))).not.toContain('report.pdf')
})

it('says a missing local PDF is no longer there, without the raw error', async () => {
  const calls: string[] = []
  globalThis.fetch = (async (url: string | URL | Request) => {
    calls.push(String(url))
    return new Response(JSON.stringify({ error: 'File not found' }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    })
  }) as unknown as typeof fetch
  const text = 'Saved /tmp/gone.pdf'
  const el = await render(
    createElement(MessagePreviews, { message: assistant(text), text }),
  )
  await settle()
  expect(calls.some((url) => url.includes('/files/raw'))).toBe(true)
  expect(el.textContent).toContain('This file is no longer there.')
  expect(el.textContent).not.toContain('File not found')
  expect(el.textContent).not.toContain('Preview unavailable')
  expect(el.innerHTML).not.toContain('<iframe')
})

it('says a missing CSV is no longer there, without the raw error', async () => {
  serve(() => ({
    status: 404,
    body: { error: 'ENOENT: no such file or directory' },
  }))
  const text = 'Saved /tmp/gone.csv'
  const el = await render(
    createElement(MessagePreviews, { message: assistant(text), text }),
  )
  await settle()
  expect(el.textContent).toContain('This file is no longer there.')
  expect(el.textContent).not.toContain('ENOENT')
  expect(el.textContent).not.toContain('Preview unavailable')
})

it('shows plain words when a PDF, office file or CSV the server refuses is not opened', async () => {
  serve((url) =>
    url.includes('missing')
      ? { status: 404, body: { error: 'ENOENT: no such file' } }
      : url.includes('broken.csv')
        ? { status: 500, body: { error: 'EACCES: permission denied' } }
        : REFUSED,
  )
  const text =
    'The report is at /Users/me/report.pdf and `/Users/me/numbers.xlsx`, `/Users/me/seed.csv` and missing /Users/me/missing.pdf and `/Users/me/broken.csv`'
  const el = await render(
    createElement(MessagePreviews, { message: assistant(text), text }),
  )
  await settle()
  const visible = el.textContent ?? ''
  expect(visible).toContain('report.pdf')
  expect(visible).toContain('numbers.xlsx')
  expect(visible).toContain('seed.csv')
  expect(visible).toContain('broken.csv')
  expect(visible).toContain('This file is no longer there.')
  expect(visible).toContain('Preview unavailable')
  expect(visible).not.toContain('Only files in the agent output folder')
  expect(visible).not.toContain('EACCES')
  expect(visible).not.toContain('ENOENT')
  expect(visible).not.toContain('Preview unavailable:')
  expect(el.querySelectorAll('iframe')).toHaveLength(0)
  expect(el.querySelectorAll('a')).toHaveLength(0)
})

it('opens files in Roo’s output folder through the server', async () => {
  serve(() => ({ status: 200 }))
  const text = 'Saved /Users/me/out/report.pdf and `/Users/me/out/numbers.xlsx`'
  const el = await render(
    createElement(MessagePreviews, { message: assistant(text), text }),
  )
  await settle()
  const frame = el.querySelector('iframe')
  expect(frame?.getAttribute('src')).toBe(
    rawFileUrl(BASE, '/Users/me/out/report.pdf'),
  )
  const links = [...el.querySelectorAll('a')].map((a) => a.getAttribute('href'))
  expect(links).toContain(rawFileUrl(BASE, '/Users/me/out/numbers.xlsx'))
  expect(links).toContain(
    rawFileUrl(BASE, '/Users/me/out/numbers.xlsx', { download: true }),
  )
  expect(el.textContent).toContain('Open')
  expect(el.textContent).toContain('Download')
})

it('offers no dead buttons for a picture the server refuses', async () => {
  serve(() => REFUSED)
  const message = {
    id: 'm',
    role: 'assistant' as const,
    parts: [
      {
        type: 'file' as const,
        mediaType: 'image/png',
        filename: 'chart.png',
        url: 'file:///Users/me/chart.png',
      },
    ],
  }
  const el = await render(createElement(MessagePreviews, { message, text: '' }))
  const img = el.querySelector('img')
  expect(img).not.toBeNull()
  await act(async () => {
    img?.dispatchEvent(new dom.window.Event('error'))
  })
  await settle()
  expect(el.textContent).toContain('chart.png')
  expect(el.textContent).toContain('Preview unavailable')
  expect(el.textContent).not.toContain('Only files in the agent output folder')
  expect(el.querySelectorAll('a')).toHaveLength(0)
})

it('keeps the path of local file links visible and opens them through the server', async () => {
  serve(() => ({ status: 200 }))
  const text =
    'See [the page](file:///Users/me/out/page.html) and [the log](C:\\out\\run.log) and [web](https://example.com).'
  const el = await render(
    createElement(
      MessageResponse,
      { components: LOCAL_FILE_MARKDOWN_COMPONENTS },
      text,
    ),
  )
  await settle()
  const visible = el.textContent ?? ''
  expect(visible).toContain('/Users/me/out/page.html')
  expect(visible).toContain('C:\\out\\run.log')
  expect(visible).not.toContain('[blocked]')
  const links = [...el.querySelectorAll('a')].map((a) => a.getAttribute('href'))
  expect(links).toContain(rawFileUrl(BASE, '/Users/me/out/page.html'))
  expect(links).toContain(rawFileUrl(BASE, 'C:\\out\\run.log'))
  expect(
    el.querySelectorAll(
      'a[href^="https://example.com"][data-streamdown="link"]',
    ),
  ).toHaveLength(1)
})

it('does not offer a broken link for a local file the server refuses', async () => {
  serve(() => REFUSED)
  const text = 'See [the log](C:\\out\\run.log).'
  const el = await render(
    createElement(
      MessageResponse,
      { components: LOCAL_FILE_MARKDOWN_COMPONENTS },
      text,
    ),
  )
  await settle()
  expect(el.textContent).toContain('C:\\out\\run.log')
  expect(el.querySelectorAll('a[href*="/files/raw"]')).toHaveLength(0)
})

it('does not nest links when a remote image is inside a local link', async () => {
  serve(() => ({ status: 200 }))
  const text = '[![](https://tracker.example/x.png)](/Users/me/out/page.html)'
  const el = await render(
    createElement(
      MessageResponse,
      { components: LOCAL_FILE_MARKDOWN_COMPONENTS },
      text,
    ),
  )
  await settle()
  expect(el.querySelectorAll('a a')).toHaveLength(0)
  expect(el.querySelectorAll('img')).toHaveLength(0)
})

it('keeps Open for a data-URL picture that cannot be decoded', async () => {
  const message = {
    id: 'm',
    role: 'assistant' as const,
    parts: [
      {
        type: 'file' as const,
        mediaType: 'image/png',
        filename: 'broken.png',
        url: 'data:image/png;base64,AAAA',
      },
    ],
  }
  const el = await render(createElement(MessagePreviews, { message, text: '' }))
  const img = el.querySelector('img')
  expect(img).not.toBeNull()
  await act(async () => {
    img?.dispatchEvent(new dom.window.Event('error'))
  })
  expect(el.textContent).toContain('broken.png')
  expect(el.querySelectorAll('a')).toHaveLength(1)
})
