import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { executeTool, pageHoldGuard } from './framework'
import { TABS_READ_LIMITS, tabs_read } from './tabs-read'
import type { PageSignals } from './web-read/walls'

interface FakeTab {
  url: string
  title: string
  contentType?: string
  body?: string
  /** Attaching to the tab fails (closed or frozen). */
  broken?: boolean
  /** The tab's main thread never answers. */
  stuck?: boolean
  /** Each read of the tab takes this long. */
  delayMs?: number
}

function fakeBrowser(tabs: Record<number, FakeTab>) {
  const navigated: string[] = []
  const created: string[] = []
  const pageSession = (tab: FakeTab) => ({
    Page: {
      setDownloadBehavior: async () => ({}),
      navigate: async ({ url }: { url: string }) => {
        navigated.push(url)
        return { frameId: 'frame' }
      },
    },
    Runtime: {
      evaluate: async ({ expression }: { expression: string }) => {
        if (tab.stuck) return new Promise(() => {})
        if (tab.delayMs) await Bun.sleep(tab.delayMs)
        const signals: PageSignals = {
          url: tab.url,
          title: tab.title,
          contentType: tab.contentType ?? 'text/html',
          rootName: 'HTML',
          textLength: tab.body?.length ?? 0,
          textSample: tab.body?.slice(0, 200) ?? '',
          matchedSelectors: [],
          signInVisible: false,
          notFreeJsonLd: false,
          feedLinks: [],
        }
        if (expression.includes('matchedSelectors')) {
          return Promise.resolve({ result: { value: signals } })
        }
        if (expression.includes('outerHTML')) {
          return Promise.resolve({
            result: { value: '<html><body><p>x</p></body></html>' },
          })
        }
        if (expression === 'document.readyState') {
          return Promise.resolve({ result: { value: 'complete' } })
        }
        // The DOM walker: the tab's readable text.
        return Promise.resolve({ result: { value: tab.body ?? '' } })
      },
    },
  })
  const session = {
    pages: {
      newPage: async (url: string) => {
        created.push(url)
        return 99
      },
      refresh: async (pageId: number) => tabs[pageId],
      getInfo: (pageId: number) => tabs[pageId],
      getTabId: (pageId: number) => pageId + 100,
      getSession: async (pageId: number) => {
        const tab = tabs[pageId]
        if (!tab || tab.broken) {
          throw new Error(
            `Unknown page ${pageId}. List pages to see what is open.`,
          )
        }
        return { session: pageSession(tab), url: tab.url }
      },
      getAttachedSession: (pageId: number) =>
        tabs[pageId]?.stuck
          ? { Runtime: { evaluate: () => new Promise(() => {}) } }
          : null,
      close: async () => {},
    },
  } as unknown as BrowserSession
  return { session, navigated, created }
}

function withPageUi(
  session: BrowserSession,
  navigations: Record<
    number,
    { pageId: number; url: string; startedAt: number }
  > = {},
) {
  Object.assign(session, {
    pageUi: {
      supported: true,
      pendingDialog: () => undefined,
      pendingNavigation: (pageId: number) => navigations[pageId],
      onDialog: () => () => {},
      onPageChange: () => () => {},
    },
  })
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
  rooDir = mkdtempSync(join(tmpdir(), 'tabs-read-test-'))
  process.env.ROO_DIR = rooDir
})
afterEach(() => {
  if (previousDir === undefined) delete process.env.ROO_DIR
  else process.env.ROO_DIR = previousDir
  rmSync(rooDir, { recursive: true, force: true })
})

describe('tabs_read', () => {
  it('reads several tabs in one call; one bad tab does not fail the rest', async () => {
    const browser = fakeBrowser({
      1: {
        url: 'https://shop-a.test/kettle',
        title: 'Kettle A',
        body: `Kettle A costs $40. ${'Stainless steel, 1.7 litres. '.repeat(20)}`,
      },
      2: {
        url: 'https://docs.test/spec.pdf',
        title: 'spec.pdf',
        contentType: 'application/pdf',
      },
      3: { url: 'https://gone.test', title: 'Gone', broken: true },
      4: {
        url: 'https://shop-b.test/kettle',
        title: 'Kettle B',
        body: `Kettle B costs $35. ${'Plastic body, 1.5 litres. '.repeat(20)}`,
      },
    })

    const result = await executeTool(
      tabs_read,
      { pages: [1, 2, 3, 4] },
      { session: browser.session },
    )

    expect(result.isError).toBeUndefined()
    const text = textOf(result)
    expect(text).toContain('Read 2 of 4 tabs.')
    expect(text).toContain('## Page 1: Kettle A')
    expect(text).toContain('URL: https://shop-a.test/kettle')
    expect(text).toContain('Kettle A costs $40.')
    expect(text).toContain('Kettle B costs $35.')
    expect(text).toContain('read it with pdf_read page=2')
    expect(text).toContain('## Page 3: Gone')
    expect(text).toContain('Status: error')
    expect(text).toContain('Unknown page 3')
    // Tabs are read as they are: nothing is opened or navigated.
    expect(browser.created).toEqual([])
    expect(browser.navigated).toEqual([])
    const structured = result.structuredContent as {
      count: number
      read: number
      tabs: Array<{ page: number; status: string }>
    }
    expect(structured.count).toBe(4)
    expect(structured.read).toBe(2)
    expect(structured.tabs.map((tab) => tab.status)).toEqual([
      'ok',
      'unsupported',
      'error',
      'ok',
    ])
  })

  it('caps each tab at its budget and spills the full text to a file', async () => {
    const long = `Long report. ${'Paragraph of findings. '.repeat(200)}`
    const browser = fakeBrowser({
      1: { url: 'https://long.test', title: 'Long', body: long },
    })

    const result = await executeTool(
      tabs_read,
      { pages: [1], maxCharsPerTab: 500 },
      { session: browser.session },
    )

    const structured = result.structuredContent as {
      tabs: Array<{ truncated: boolean; path: string; length: number }>
    }
    const tab = structured.tabs[0]
    expect(tab?.truncated).toBe(true)
    expect(tab?.length).toBe(500)
    expect(readFileSync(tab?.path ?? '', 'utf8')).toContain(long.trim())
    expect(textOf(result)).toContain(`Full text: ${tab?.path}`)
  })

  it(`refuses more than ${TABS_READ_LIMITS.MAX_TABS} tabs`, async () => {
    const browser = fakeBrowser({})
    const result = await executeTool(
      tabs_read,
      { pages: Array.from({ length: 11 }, (_, index) => index + 1) },
      { session: browser.session },
    )
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('Invalid arguments for tabs_read')
  })
})

describe('tabs_read with a tab that cannot answer', () => {
  const saved = { ...pageHoldGuard }
  afterEach(() => {
    Object.assign(pageHoldGuard, saved)
  })

  it('reports a busy tab in its own section without holding back the others', async () => {
    pageHoldGuard.busyProbeAfterMs = 20
    pageHoldGuard.busyGraceMs = 80
    const browser = fakeBrowser({
      1: {
        url: 'https://good.test/',
        title: 'Good',
        body: `Readable content. ${'More text. '.repeat(20)}`,
      },
      2: { url: 'https://stuck.test/', title: 'Stuck', stuck: true },
    })
    withPageUi(browser.session)
    const result = await Promise.race([
      executeTool(tabs_read, { pages: [1, 2] }, { session: browser.session }),
      Bun.sleep(2_000).then(() => 'still waiting' as const),
    ])
    expect(result).not.toBe('still waiting')
    if (result === 'still waiting') return
    const text = textOf(result)
    expect(text).toContain('Read 1 of 2 tabs.')
    expect(text).toContain('Readable content.')
    expect(text).toContain('## Page 2: Stuck')
    expect(text).toContain('page 2 has not responded')
    expect(text).not.toContain('keeps running')
    expect(text).toContain('stopped its work')
    expect(result.isError).toBeUndefined()
  })

  it('reports a tab waiting on a silent server in its own section', async () => {
    pageHoldGuard.navigationGraceMs = 80
    const browser = fakeBrowser({
      1: {
        url: 'https://good.test/',
        title: 'Good',
        body: `Readable content. ${'More text. '.repeat(20)}`,
      },
      2: { url: 'https://slow.test/', title: 'Slow', stuck: true },
    })
    withPageUi(browser.session, {
      2: { pageId: 2, url: 'https://slow.test/', startedAt: Date.now() },
    })
    const result = await Promise.race([
      executeTool(tabs_read, { pages: [1, 2] }, { session: browser.session }),
      Bun.sleep(2_000).then(() => 'still waiting' as const),
    ])
    expect(result).not.toBe('still waiting')
    if (result === 'still waiting') return
    const text = textOf(result)
    expect(text).toContain('Read 1 of 2 tabs.')
    expect(text).toContain('Readable content.')
    expect(text).toContain('## Page 2: Slow')
    expect(text).toContain('server has not answered')
  })

  it('reads tabs with a budget above the timer limit', async () => {
    const browser = fakeBrowser({
      1: {
        url: 'https://good.test/',
        title: 'Good',
        body: `Readable content. ${'More text. '.repeat(20)}`,
        delayMs: 20,
      },
    })
    withPageUi(browser.session)
    const result = await Promise.race([
      executeTool(
        tabs_read,
        { pages: [1] },
        { session: browser.session, callBudgetMs: Number.MAX_SAFE_INTEGER },
      ),
      Bun.sleep(2_000).then(() => 'still waiting' as const),
    ])
    expect(result).not.toBe('still waiting')
    if (result === 'still waiting') return
    const text = textOf(result)
    expect(text).toContain('Read 1 of 1 tab.')
    expect(text).toContain('Readable content.')
    expect(text).not.toContain('time budget')
  })

  it('hands back the tabs it read when the call budget runs out', async () => {
    const browser = fakeBrowser({
      1: {
        url: 'https://good.test/',
        title: 'Good',
        body: `Readable content. ${'More text. '.repeat(20)}`,
      },
      2: { url: 'https://stuck.test/', title: 'Stuck', stuck: true },
    })
    withPageUi(browser.session)
    const result = await Promise.race([
      executeTool(
        tabs_read,
        { pages: [1, 2] },
        { session: browser.session, callBudgetMs: 250 },
      ),
      Bun.sleep(2_000).then(() => 'still waiting' as const),
    ])
    expect(result).not.toBe('still waiting')
    if (result === 'still waiting') return
    const text = textOf(result)
    expect(text).toContain('Read 1 of 2 tabs.')
    expect(text).toContain('Readable content.')
    expect(text).toContain('## Page 2: Stuck')
    expect(text).toContain('time budget')
  })
})
