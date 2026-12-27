import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { executeTool } from './framework'
import { web_read } from './web-read'
import { PAGE_ACCESS_LIMITS } from './web-read/page-access'
import type { PageSignals } from './web-read/walls'

const articleHtml = readFileSync(
  join(import.meta.dir, 'web-read', 'fixtures', 'article-consent.html'),
  'utf8',
)
const ARTICLE_URL = 'https://coastal.example/tide-pools-winter'

interface FakeBrowser {
  session: BrowserSession
  created: string[]
  navigated: string[]
  closed: number[]
}

function fakeBrowser(
  signals: Partial<PageSignals> = {},
  override?: (expression: string) => unknown,
  navigate?: (url: string) => Promise<unknown>,
): FakeBrowser {
  const created: string[] = []
  const navigated: string[] = []
  const closed: number[] = []
  const pageSignals: PageSignals = {
    url: ARTICLE_URL,
    title: 'How Tide Pools Survive the Winter | Coastal Notes',
    contentType: 'text/html',
    rootName: 'HTML',
    textLength: 3_000,
    textSample: 'How Tide Pools Survive the Winter',
    matchedSelectors: [],
    signInVisible: false,
    notFreeJsonLd: false,
    feedLinks: [],
    ...signals,
  }
  const respond = (expression: string): unknown => {
    const overridden = override?.(expression)
    if (overridden !== undefined) return overridden
    if (expression === 'document.readyState') return 'complete'
    if (
      expression.startsWith('(document.body ? document.body.innerText.length')
    )
      return 3_000
    if (expression.includes('matchedSelectors')) return pageSignals
    if (expression === 'Boolean(window.__rooAutoconsent)') return true
    if (expression.includes('__rooAutoconsent.start(')) return undefined
    if (expression.includes('__rooAutoconsent.state')) {
      return {
        lifecycle: 'nothingDetected',
        detectedCmps: [],
        clicks: 0,
        messages: [],
      }
    }
    if (expression.includes('"cmps"')) return null
    if (expression.includes('outerHTML')) return articleHtml
    return 'dom walker text'
  }
  const pageSession = {
    Page: {
      setDownloadBehavior: async () => ({}),
      navigate: async ({ url }: { url: string }) => {
        navigated.push(url)
        return navigate ? await navigate(url) : { frameId: 'frame-1' }
      },
    },
    Runtime: {
      evaluate: async ({ expression }: { expression: string }) => ({
        result: { value: respond(expression) },
      }),
    },
  }
  const session = {
    pages: {
      newPage: async (url: string) => {
        created.push(url)
        return 9
      },
      getSession: async () => ({
        session: pageSession,
        targetId: 'target-9',
        sessionId: 'session-9',
        url: ARTICLE_URL,
      }),
      close: async (pageId: number) => {
        closed.push(pageId)
      },
      refresh: async () => ({ url: pageSignals.url }),
      getInfo: () => ({ url: pageSignals.url }),
      getAttachedSession: () => pageSession,
      getTabId: () => 99,
    },
  } as unknown as BrowserSession
  return { session, created, navigated, closed }
}

function textOf(result: { content: unknown[] }): string {
  return result.content
    .map((item) => (item as { text?: string }).text ?? '')
    .join('\n')
}

let rooDir = ''
let previousDir: string | undefined
beforeEach(() => {
  previousDir = process.env.ROO_DIR
  rooDir = mkdtempSync(join(tmpdir(), 'web-read-test-'))
  process.env.ROO_DIR = rooDir
})
afterEach(() => {
  if (previousDir === undefined) delete process.env.ROO_DIR
  else process.env.ROO_DIR = previousDir
  rmSync(rooDir, { recursive: true, force: true })
})

describe('web_read', () => {
  it('reads a URL in a background tab, extracts the article and closes the tab', async () => {
    const browser = fakeBrowser()
    const result = await executeTool(
      web_read,
      { url: ARTICLE_URL },
      { session: browser.session },
    )
    const text = textOf(result)
    expect(result.isError).toBeFalsy()
    expect(browser.created).toEqual(['about:blank'])
    expect(browser.navigated).toEqual([ARTICLE_URL])
    expect(browser.closed).toEqual([9])
    expect(text).toContain(`Source: ${ARTICLE_URL}`)
    expect(text).toContain('Extractor: defuddle')
    expect(text).toContain('Access: ok')
    expect(text).toContain('[UNTRUSTED_PAGE_CONTENT')
    expect(text).toContain('# How Tide Pools Survive the Winter')
    expect(text).not.toContain('812 partners')
    expect(result.structuredContent).toMatchObject({
      status: 'ok',
      extractor: 'defuddle',
      page: null,
      truncated: false,
    })
  })

  it('hands a CAPTCHA to the user and leaves the tab open', async () => {
    const browser = fakeBrowser({ title: 'Just a moment...', textLength: 120 })
    const result = await executeTool(
      web_read,
      { url: ARTICLE_URL },
      { session: browser.session },
    )
    const text = textOf(result)
    expect(browser.closed).toEqual([])
    expect(text).toContain('Status: captcha')
    expect(text).toContain('captcha: hand off to the user')
    expect(text).toContain('Tab left open as page 9.')
    expect(text).not.toContain('UNTRUSTED_PAGE_CONTENT')
  })

  it('reports a login wall without inventing content', async () => {
    const browser = fakeBrowser({
      url: 'https://www.linkedin.com/authwall?trk=x',
      textLength: 400,
    })
    const result = await executeTool(
      web_read,
      { url: 'https://www.linkedin.com/in/someone' },
      { session: browser.session },
    )
    expect(textOf(result)).toContain('login required')
    expect(result.structuredContent).toMatchObject({
      status: 'login_required',
      extractor: null,
      page: 9,
    })
  })

  it('reads an open page in raw mode without opening or closing tabs', async () => {
    const browser = fakeBrowser()
    const result = await executeTool(
      web_read,
      { page: 4, mode: 'raw', dismissConsent: false },
      { session: browser.session },
    )
    expect(browser.created).toEqual([])
    expect(browser.closed).toEqual([])
    expect(textOf(result)).toContain('Extractor: dom')
    expect(textOf(result)).toContain('dom walker text')
  })

  it('spills long content to an output file', async () => {
    const browser = fakeBrowser()
    const result = await executeTool(
      web_read,
      { url: ARTICLE_URL, maxChars: 500, dismissConsent: false },
      { session: browser.session },
    )
    const structured = result.structuredContent as { path: string }
    expect(result.structuredContent).toMatchObject({ truncated: true })
    expect(readFileSync(structured.path, 'utf8')).toContain('Slow metabolisms')
    expect(textOf(result)).toContain('Full text saved to:')
  })

  it('reads a feed that Chromium renders as plain text', async () => {
    const rss = readFileSync(
      join(import.meta.dir, 'web-read', 'fixtures', 'feed.rss'),
      'utf8',
    )
    const browser = fakeBrowser(
      {
        url: 'https://coastal.example/feed',
        contentType: 'text/plain',
        textSample: rss.slice(0, 3000),
      },
      (expression) => (expression.includes('XMLSerializer') ? rss : undefined),
    )
    const result = await executeTool(
      web_read,
      { url: 'https://coastal.example/feed' },
      { session: browser.session },
    )
    const text = textOf(result)
    expect(text).toContain('Extractor: feed:rss')
    expect(text).toContain('1. [How Tide Pools Survive the Winter]')
  })

  it('returns after its time limit when the server never answers, and closes the tab', async () => {
    const browser = fakeBrowser({}, undefined, () => new Promise(() => {}))
    const limits = PAGE_ACCESS_LIMITS as unknown as { LOAD_RETURN_MS: number }
    const saved = limits.LOAD_RETURN_MS
    limits.LOAD_RETURN_MS = 20
    let result: Awaited<ReturnType<typeof executeTool>> | 'stuck'
    try {
      result = await Promise.race([
        executeTool(
          web_read,
          { url: ARTICLE_URL, mode: 'raw', dismissConsent: false },
          { session: browser.session },
        ),
        new Promise<'stuck'>((resolve) =>
          setTimeout(() => resolve('stuck'), 500),
        ),
      ])
    } finally {
      limits.LOAD_RETURN_MS = saved
    }
    expect(result).not.toBe('stuck')
    if (result === 'stuck') return
    expect(result.structuredContent).toMatchObject({ status: 'unreachable' })
    expect(textOf(result)).toContain('has not answered')
    expect(browser.closed).toEqual([9])
  })

  it('closes its tab when stopped while the server has not answered', async () => {
    const browser = fakeBrowser({}, undefined, () => new Promise(() => {}))
    const stop = new AbortController()
    const hung = executeTool(
      web_read,
      { url: ARTICLE_URL, mode: 'raw', dismissConsent: false },
      { session: browser.session, signal: stop.signal },
    ).catch((error: Error) => error)
    while (browser.navigated.length === 0)
      await new Promise((resolve) => setTimeout(resolve, 1))
    stop.abort()
    const outcome = await Promise.race([
      hung,
      new Promise<'stuck'>((resolve) =>
        setTimeout(() => resolve('stuck'), 500),
      ),
    ])
    expect(outcome).toBeInstanceOf(Error)
    expect(browser.closed).toEqual([9])
  })

  it('requires exactly one of url or page', async () => {
    const browser = fakeBrowser()
    const both = await executeTool(
      web_read,
      { url: ARTICLE_URL, page: 1 },
      { session: browser.session },
    )
    expect(both.isError).toBe(true)
    const neither = await executeTool(
      web_read,
      {},
      { session: browser.session },
    )
    expect(neither.isError).toBe(true)
    const file = await executeTool(
      web_read,
      { url: 'file:///etc/passwd' },
      { session: browser.session },
    )
    expect(file.isError).toBe(true)
  })
})
