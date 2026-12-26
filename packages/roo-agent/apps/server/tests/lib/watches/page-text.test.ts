import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import {
  BrowserUnavailableError,
  htmlToText,
  readPageText,
  SelectorNotFoundError,
} from '../../../src/lib/watches/page-text'
import { normalizeText } from '../../../src/lib/watches/text-diff'

const HTML = `<!doctype html><html><head><title>T</title><style>.x{}</style></head>
<body><h1>Title</h1><script>var secret = 1</script>
<div id="price">Price: <b>$10</b> &amp; tax</div><p>Other &#39;text&#39;</p></body></html>`

describe('htmlToText', () => {
  it('extracts visible body text, skipping scripts and styles', async () => {
    const text = normalizeText(await htmlToText(HTML))
    expect(text).toBe("Title\nPrice: $10 & tax\nOther 'text'")
  })

  it('extracts only the selector', async () => {
    expect(normalizeText(await htmlToText(HTML, '#price'))).toBe(
      'Price: $10 & tax',
    )
  })

  it('reports a selector that matches nothing', async () => {
    await expect(htmlToText(HTML, '#missing')).rejects.toBeInstanceOf(
      SelectorNotFoundError,
    )
  })
})

describe('readPageText', () => {
  it('falls back to fetch when there is no browser', async () => {
    const fetchImpl = (async () =>
      new Response(HTML, {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })) as unknown as typeof fetch
    const result = await readPageText({
      url: 'https://example.com',
      selector: '#price',
      browserSession: null,
      fetchImpl,
    })
    expect(result.source).toBe('fetch')
    expect(normalizeText(result.text)).toBe('Price: $10 & tax')
  })

  it('surfaces HTTP failures', async () => {
    const fetchImpl = (async () =>
      new Response('nope', { status: 503 })) as unknown as typeof fetch
    await expect(
      readPageText({ url: 'https://example.com', fetchImpl }),
    ).rejects.toThrow('HTTP 503')
  })
})

describe('readPageText when the browser cannot open a tab', () => {
  const window = { windowId: 1, windowType: 'normal', browserProfileId: 'P' }
  const newPage = async () => {
    throw new Error('No browser window available')
  }
  const cases: Array<[string, object]> = [
    ['it is disconnected', { isConnected: () => false }],
    ['no window is open', { windows: { list: async () => [] } }],
    [
      'only a private window is open',
      {
        windows: {
          list: async () => [{ ...window, browserProfileId: undefined }],
        },
      },
    ],
    ['the window closes meanwhile', {}],
  ]

  it.each(cases)(
    'does not download the page signed out: %s',
    async (_, state) => {
      let fetched = false
      const reading = readPageText({
        url: 'https://example.com',
        browserSession: {
          isConnected: () => true,
          windows: { list: async () => [window] },
          pages: { newPage },
          ...state,
        } as unknown as BrowserSession,
        fetchImpl: (async () => {
          fetched = true
          return new Response('Sign in')
        }) as unknown as typeof fetch,
      })
      await expect(reading).rejects.toBeInstanceOf(BrowserUnavailableError)
      expect(fetched).toBe(false)
    },
  )
})

describe('readPageText in the browser', () => {
  /** A browser whose tab ends up showing `href` with `text` after goto. */
  function browserShowing(href: string, text: string, status = 200) {
    const closed: number[] = []
    const openedIn: unknown[] = []
    const session = {
      isConnected: () => true,
      windows: {
        list: async () => [
          // A private window, used last: it has no profile id.
          { windowId: 2, windowType: 'normal', browserContextId: 'Default' },
          { windowId: 3, windowType: 'popup', browserProfileId: 'P' },
          { windowId: 1, windowType: 'normal', browserProfileId: 'P' },
        ],
      },
      nav: () => ({ goto: async () => ({ complete: true }) }),
      pages: {
        newPage: async (_url: string, opts: { windowId?: number }) => {
          openedIn.push(opts.windowId)
          return 7
        },
        close: async (id: number) => {
          closed.push(id)
        },
        getSession: async () => ({
          session: {
            Runtime: {
              evaluate: async ({ expression }: { expression: string }) => ({
                result: {
                  value: new Function(
                    'document',
                    'location',
                    'performance',
                    `return ${expression}`,
                  )(
                    { body: { innerText: text } },
                    { href },
                    { getEntriesByType: () => [{ responseStatus: status }] },
                  ),
                },
              }),
            },
          },
        }),
      },
    } as unknown as BrowserSession
    return { session, closed, openedIn }
  }

  it('reads the page the tab shows', async () => {
    const { session, closed } = browserShowing('https://example.com/', 'Hello')
    const result = await readPageText({
      url: 'https://example.com',
      browserSession: session,
    })
    expect(result).toEqual({ text: 'Hello', source: 'browser' })
    expect(closed).toEqual([7])
  })

  it('opens its tab in a normal window when a private one was used last', async () => {
    const { session, openedIn } = browserShowing('https://example.com/', 'Hi')
    await readPageText({ url: 'https://example.com', browserSession: session })
    expect(openedIn).toEqual([1])
  })

  it.each([
    ['chrome-error://chromewebdata/', 'No internet'],
    ['about:blank', ''],
  ])('fails instead of returning the text of %s', async (href, text) => {
    const { session, closed } = browserShowing(href, text)
    await expect(
      readPageText({ url: 'https://example.com', browserSession: session }),
    ).rejects.toThrow('The page could not be loaded')
    expect(closed).toEqual([7])
  })

  it("fails instead of returning a site's error page", async () => {
    const { session, closed } = browserShowing(
      'https://example.com/',
      '502 Bad Gateway',
      502,
    )
    await expect(
      readPageText({ url: 'https://example.com', browserSession: session }),
    ).rejects.toThrow('The page answered HTTP 502')
    expect(closed).toEqual([7])
  })
})
