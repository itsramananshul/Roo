import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import {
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

describe('readPageText in the browser', () => {
  /** A browser whose tab ends up showing `href` with `text` after goto. */
  function browserShowing(href: string, text: string) {
    const closed: number[] = []
    const session = {
      isConnected: () => true,
      nav: () => ({ goto: async () => ({ complete: true }) }),
      pages: {
        newPage: async () => 7,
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
                    `return ${expression}`,
                  )({ body: { innerText: text } }, { href }),
                },
              }),
            },
          },
        }),
      },
    } as unknown as BrowserSession
    return { session, closed }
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
})
