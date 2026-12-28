import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { noteUserAsked } from './challenge-handoff'
import { downloadsOf } from './downloads-tracker'
import { executeTool } from './framework'
import { web_read } from './web-read'
import { PAGE_ACCESS_LIMITS, pageFetch } from './web-read/page-access'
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
  fire: (event: string, payload: Record<string, unknown>) => void
  canceled: string[]
  behaviorCalls: Array<{ behavior?: string; eventsEnabled?: boolean }>
  pageBehaviors: string[]
}

function fakeBrowser(
  signals: Partial<PageSignals> = {},
  override?: (expression: string) => unknown,
  navigate?: (url: string) => Promise<unknown>,
): FakeBrowser {
  const created: string[] = []
  const navigated: string[] = []
  const closed: number[] = []
  const canceled: string[] = []
  const behaviorCalls: Array<{ behavior?: string; eventsEnabled?: boolean }> =
    []
  const pageBehaviors: string[] = []
  const handlers = new Map<
    string,
    Array<(event: Record<string, unknown>) => void>
  >()
  const fire = (event: string, payload: Record<string, unknown>) => {
    for (const handler of [...(handlers.get(event) ?? [])]) handler(payload)
  }
  const protocol = {
    Browser: {
      on: (
        event: string,
        handler: (payload: Record<string, unknown>) => void,
      ) => {
        handlers.set(event, [...(handlers.get(event) ?? []), handler])
        return () => {
          handlers.set(
            event,
            (handlers.get(event) ?? []).filter((item) => item !== handler),
          )
        }
      },
      setDownloadBehavior: async (params: {
        behavior?: string
        eventsEnabled?: boolean
      }) => {
        behaviorCalls.push(params)
      },
      cancelDownload: async ({ guid }: { guid: string }) => {
        canceled.push(guid)
      },
    },
  }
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
      setDownloadBehavior: async ({ behavior }: { behavior: string }) => {
        pageBehaviors.push(behavior)
      },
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
  const info = (pageId: number, tabId: number, targetId: string) => ({
    pageId,
    tabId,
    targetId,
    url: pageSignals.url,
  })
  const session = {
    protocol,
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
      getInfo: (pageId: number) =>
        pageId === 9 ? info(9, 99, 'target-9') : undefined,
      getInfoByTarget: (targetId: string) =>
        targetId === 'target-9'
          ? info(9, 99, 'target-9')
          : targetId === 'other-tab'
            ? info(4, 44, 'other-tab')
            : undefined,
      getAttachedSession: () => pageSession,
      getTabId: () => 99,
    },
  } as unknown as BrowserSession
  return {
    session,
    created,
    navigated,
    closed,
    fire,
    canceled,
    behaviorCalls,
    pageBehaviors,
  }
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

describe('pageFetch decoding', () => {
  it('decodes a feed in the charset its content type names', async () => {
    const session = {
      Runtime: {
        evaluate: async ({ expression }: { expression: string }) => {
          const fetchStub = async () =>
            new Response(new Uint8Array([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]), {
              headers: {
                'content-type': 'application/rss+xml; charset=windows-1251',
              },
            })
          const value = await new Function('fetch', `return ${expression}`)(
            fetchStub,
          )
          return { result: { value } }
        },
      },
    } as unknown as Parameters<typeof pageFetch>[0]
    const fetched = await pageFetch(session, 'https://coastal.example/feed')
    expect(fetched.text).toBe('Привет')
  })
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

  // The text of a first request is checked by the two tests above.
  it.each([
    ['check', { title: 'Just a moment...', textLength: 120 }],
    ['login', { url: 'https://coastal.example/login', textLength: 400 }],
  ])(
    'does not send the agent back about a %s the user was asked about',
    async (_, signals) => {
      const { session } = fakeBrowser(signals)
      noteUserAsked(session, 'conversation:a', 4, [ARTICLE_URL], false)
      const result = await executeTool(web_read, { url: ARTICLE_URL }, {
        session,
        caller: { id: 'conversation:a', label: 'run' },
      } as never)
      expect(textOf(result)).toContain('do not ask again')
      expect(textOf(result)).not.toMatch(
        /hand off to the user|ask the user to/i,
      )
    },
  )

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
    expect(browser.pageBehaviors).toEqual([])
    browser.fire('downloadWillBegin', {
      guid: 'after-stop',
      frameId: 'target-9',
      url: ARTICLE_URL,
    })
    await Bun.sleep(0)
    expect(browser.canceled).toEqual([])
  })

  it('cancels only the hidden tab download and leaves other tabs and browser behavior alone', async () => {
    let browser: FakeBrowser
    browser = fakeBrowser({}, undefined, async () => {
      browser.fire('downloadWillBegin', {
        guid: 'other',
        frameId: 'other-tab',
        url: ARTICLE_URL,
      })
      browser.fire('downloadWillBegin', {
        guid: 'own',
        frameId: 'target-9',
        url: ARTICLE_URL,
      })
      return { frameId: 'frame-1' }
    })
    const result = await executeTool(
      web_read,
      { url: ARTICLE_URL },
      { session: browser.session },
    )
    expect(result.isError).toBeFalsy()
    expect(browser.canceled).toEqual(['own'])
    expect(browser.pageBehaviors).toEqual([])
    expect(
      browser.behaviorCalls.every((call) => call.behavior === 'default'),
    ).toBe(true)
  })

  it('stops cancelling downloads once a kept tab is left open for the user', async () => {
    const browser = fakeBrowser()
    const result = await executeTool(
      web_read,
      { url: ARTICLE_URL, keepOpen: true },
      { session: browser.session },
    )
    expect(result.isError).toBeFalsy()
    expect(browser.closed).toEqual([])
    expect(browser.pageBehaviors).toEqual([])
    browser.fire('downloadWillBegin', {
      guid: 'later',
      frameId: 'target-9',
      url: ARTICLE_URL,
    })
    await Bun.sleep(0)
    expect(browser.canceled).toEqual([])
    expect(
      downloadsOf(browser.session)
        ?.list()
        .map((record) => record.guid),
    ).toContain('later')
  })

  it('cancels a hidden download reported just after an attachment navigation returns', async () => {
    let browser: FakeBrowser
    browser = fakeBrowser({}, undefined, async () => {
      setTimeout(() => {
        browser.fire('downloadWillBegin', {
          guid: 'late-own',
          frameId: 'target-9',
          url: 'https://coastal.example/file.pdf',
        })
      }, 20)
      return { isDownload: true }
    })
    const result = await executeTool(
      web_read,
      { url: 'https://coastal.example/file.pdf' },
      { session: browser.session },
    )
    expect(result.isError).toBeFalsy()
    expect(textOf(result)).toContain('Status: unsupported')
    expect(browser.canceled).toEqual(['late-own'])
    expect(browser.pageBehaviors).toEqual([])
  })

  it('stops watching downloads after a failed read', async () => {
    const browser = fakeBrowser({}, undefined, async () => {
      throw new Error('navigation failed')
    })
    const result = await executeTool(
      web_read,
      { url: ARTICLE_URL },
      { session: browser.session },
    )
    expect(result.isError).toBe(true)
    expect(browser.pageBehaviors).toEqual([])
    browser.fire('downloadWillBegin', {
      guid: 'late',
      frameId: 'target-9',
      url: ARTICLE_URL,
    })
    await Bun.sleep(0)
    expect(browser.canceled).toEqual([])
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
