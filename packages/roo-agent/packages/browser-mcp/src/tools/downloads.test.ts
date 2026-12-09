import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { download } from './download'
import { downloads } from './downloads'
import { DownloadTracker } from './downloads-tracker'
import { executeTool } from './framework'

type Handler = (event: Record<string, unknown>) => void

/** A Browser CDP domain that records calls and lets the test fire events. */
function fakeBrowser() {
  const handlers = new Map<string, Handler[]>()
  const calls: Array<{ method: string; params: unknown }> = []
  return {
    calls,
    fire(event: string, payload: Record<string, unknown>) {
      for (const handler of handlers.get(event) ?? []) handler(payload)
    },
    domain: {
      on(event: string, handler: Handler) {
        handlers.set(event, [...(handlers.get(event) ?? []), handler])
      },
      async setDownloadBehavior(params: unknown) {
        calls.push({ method: 'setDownloadBehavior', params })
      },
      async cancelDownload(params: unknown) {
        calls.push({ method: 'cancelDownload', params })
      },
    },
  }
}

function sessionWith(
  browser: ReturnType<typeof fakeBrowser>,
  onClick: () => void = () => {},
): BrowserSession {
  return {
    protocol: { Browser: browser.domain },
    connectionEpoch: () => 0,
    input: () => ({ click: async () => onClick() }),
    pages: {},
  } as unknown as BrowserSession
}

function textOf(result: { content?: unknown }): string {
  return (result.content as Array<{ type: string; text?: string }>)
    .map((item) => item.text ?? '')
    .join('\n')
}

let rooDir: string
let previousRooDir: string | undefined

beforeEach(() => {
  rooDir = mkdtempSync(join(tmpdir(), 'roo-downloads-test-'))
  previousRooDir = process.env.ROO_DIR
  process.env.ROO_DIR = rooDir
})

afterEach(() => {
  if (previousRooDir === undefined) delete process.env.ROO_DIR
  else process.env.ROO_DIR = previousRooDir
  rmSync(rooDir, { recursive: true, force: true })
})

describe('DownloadTracker waits', () => {
  it('waits for a start with no limit when no check-in is given', async () => {
    const browser = fakeBrowser()
    const tracker = new DownloadTracker(browser.domain as never)
    const cursor = tracker.cursor()
    const pending = tracker.waitForStart(cursor, undefined)
    setTimeout(
      () =>
        browser.fire('downloadWillBegin', {
          guid: 'g1',
          url: 'https://example.com/a.pdf',
          suggestedFilename: 'a.pdf',
        }),
      20,
    )
    expect((await pending)?.guid).toBe('g1')
  })

  it('reports an unfinished download at the check-in and keeps tracking it', async () => {
    const browser = fakeBrowser()
    const tracker = new DownloadTracker(browser.domain as never)
    browser.fire('downloadWillBegin', {
      guid: 'g2',
      url: 'https://example.com/big.zip',
      suggestedFilename: 'big.zip',
    })
    const early = await tracker.waitForFinish('g2', undefined, 10)
    expect(early.state).toBe('inProgress')

    browser.fire('downloadProgress', {
      guid: 'g2',
      state: 'completed',
      receivedBytes: 10,
      totalBytes: 10,
      filePath: '/tmp/big.zip',
    })
    const done = await tracker.waitForFinish('g2')
    expect(done.state).toBe('completed')
    expect(done.filePath).toBe('/tmp/big.zip')
  })
})

describe('download / downloads under a client call budget', () => {
  it('hands back a slow download with its guid, and downloads wait finishes it', async () => {
    const browser = fakeBrowser()
    const session = sessionWith(browser, () =>
      browser.fire('downloadWillBegin', {
        guid: 'g3',
        url: 'https://example.com/report.csv',
        suggestedFilename: 'report.csv',
      }),
    )
    const first = await executeTool(
      download,
      { page: 1, ref: 'e1' },
      { session, callBudgetMs: 30 },
    )
    expect(first.isError).toBeFalsy()
    expect(first.structuredContent).toMatchObject({
      stillDownloading: true,
      guid: 'g3',
    })
    expect(textOf(first)).toContain('still downloading')
    // The private folder is restored to the browser default on hand-back.
    expect(browser.calls.at(-1)?.params).toMatchObject({ behavior: 'default' })

    const second = executeTool(
      downloads,
      { action: 'wait', guid: 'g3' },
      { session, callBudgetMs: 5_000 },
    )
    setTimeout(
      () =>
        browser.fire('downloadProgress', {
          guid: 'g3',
          state: 'completed',
          receivedBytes: 5,
          totalBytes: 5,
          filePath: join(rooDir, 'report.csv'),
        }),
      10,
    )
    const result = await second
    expect(result.structuredContent).toMatchObject({
      download: { guid: 'g3', state: 'completed' },
    })
  })

  it('hands back a click that has not started a download yet with a since handle', async () => {
    const browser = fakeBrowser()
    const session = sessionWith(browser)
    const first = await executeTool(
      download,
      { page: 1, ref: 'e2' },
      { session, callBudgetMs: 20 },
    )
    const structured = first.structuredContent as {
      started: boolean
      stillWaiting: boolean
      since: number
    }
    expect(structured.started).toBe(false)
    expect(structured.stillWaiting).toBe(true)

    // The site finishes preparing the file later; `since` still finds it.
    const waiting = executeTool(
      downloads,
      { action: 'wait', since: structured.since },
      { session },
    )
    setTimeout(() => {
      browser.fire('downloadWillBegin', {
        guid: 'g4',
        url: 'https://example.com/late.pdf',
        suggestedFilename: 'late.pdf',
      })
      browser.fire('downloadProgress', {
        guid: 'g4',
        state: 'completed',
        receivedBytes: 1,
        totalBytes: 1,
        filePath: '/Users/someone/Downloads/late.pdf',
      })
    }, 10)
    const result = await waiting
    expect(result.structuredContent).toMatchObject({
      download: { guid: 'g4', state: 'completed' },
    })
  })

  it('downloads wait with since hands back again while nothing has started', async () => {
    const browser = fakeBrowser()
    const session = sessionWith(browser)
    const result = await executeTool(
      downloads,
      { action: 'wait', since: 1 },
      { session, callBudgetMs: 10 },
    )
    expect(result.isError).toBeFalsy()
    expect(result.structuredContent).toMatchObject({
      stillWaiting: true,
      since: 1,
    })
  })
})
