import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PendingDialog } from '@roo/browser-core/core/page-ui'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { download } from './download'
import { downloads } from './downloads'
import {
  DownloadTracker,
  downloadsOf,
  downloadTiming,
} from './downloads-tracker'
import { executeTool, pageHoldGuard } from './framework'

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

describe('where a download comes from', () => {
  it('is a website only if one sent it or shows the page that made it', async () => {
    const WEB = 'https://shop.example/invoice'
    const LOCAL = 'file:///docs/a.html'
    for (const [url, page, fromWebsite] of [
      [WEB, WEB, true],
      ['data:text/csv,a', WEB, true],
      ['blob:https://shop.example/1', undefined, true],
      ['https://cdn.example/a.zip', LOCAL, true],
      ['file:///docs/a.pdf', LOCAL, false],
      ['data:image/png;base64,AA', LOCAL, false],
      ['blob:null/1', LOCAL, false],
      ['blob:null/1', undefined, false],
    ] as const) {
      const browser = fakeBrowser()
      const session = sessionWith(browser)
      Object.assign(session.pages, {
        getInfoByTarget: () => page && { tabId: 7, url: page },
      })
      const tracker = downloadsOf(session)
      browser.fire('downloadWillBegin', {
        guid: 'g',
        url,
        frameId: 'frame',
        suggestedFilename: 'a',
      })
      const [record] = tracker?.list() ?? []
      expect(record?.fromWebsite, `${url} in ${page}`).toBe(fromWebsite)
    }
  })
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

describe('a download the site takes long to prepare', () => {
  const saved = { ...pageHoldGuard }
  afterEach(() => {
    Object.assign(pageHoldGuard, saved)
  })

  /** A page that is held, click included, until its server has answered. */
  function slowSite(browser: ReturnType<typeof fakeBrowser>) {
    let navigation: { url: string; startedAt: number } | undefined
    let answer = () => {}
    let clicks = 0
    const answered = new Promise<void>((resolve) => {
      answer = resolve
    })
    const session = {
      ...sessionWith(browser),
      pageUi: {
        supported: true,
        pendingDialog: () => undefined,
        pendingNavigation: () => navigation,
      },
      input: () => ({
        click: async () => {
          clicks++
          navigation ??= {
            url: 'https://example.com/export',
            startedAt: Date.now(),
          }
          await answered
        },
      }),
    } as unknown as BrowserSession
    return {
      session,
      clicks: () => clicks,
      leaveBehind() {
        navigation = {
          url: 'https://example.com/',
          startedAt: Date.now() - 1000,
        }
      },
      sendFile() {
        navigation = undefined
        answer()
        browser.fire('downloadWillBegin', {
          guid: 'g-export',
          url: 'https://example.com/export',
          suggestedFilename: 'export.csv',
        })
        browser.fire('downloadProgress', {
          guid: 'g-export',
          state: 'completed',
          receivedBytes: 3,
          totalBytes: 3,
          filePath: join(rooDir, 'export.csv'),
        })
      },
    }
  }

  it('gets the file with one click, past the grace period for a silent server', async () => {
    pageHoldGuard.navigationGraceMs = 50
    const site = slowSite(fakeBrowser())
    setTimeout(() => site.sendFile(), 300)
    const result = await executeTool(
      download,
      { page: 1, ref: 'e1' },
      { session: site.session },
    )
    expect(result.structuredContent).toMatchObject({
      path: join(rooDir, 'export.csv'),
    })
    expect(site.clicks()).toBe(1)
  })

  it('gives the since handle in time while the click is still held', async () => {
    const site = slowSite(fakeBrowser())
    const result = await Promise.race([
      executeTool(
        download,
        { page: 1, ref: 'e1' },
        { session: site.session, callBudgetMs: 30 },
      ),
      Bun.sleep(2_000).then(() => undefined),
    ])
    expect(result?.structuredContent).toMatchObject({
      stillWaiting: true,
      since: expect.any(Number),
    })
  })

  it('still hands back a page that was waiting on its server before the call', async () => {
    pageHoldGuard.navigationGraceMs = 50
    const site = slowSite(fakeBrowser())
    site.leaveBehind()
    const result = await Promise.race([
      executeTool(download, { page: 1, ref: 'e1' }, { session: site.session }),
      Bun.sleep(2_000).then(() => undefined),
    ])
    expect(result?.structuredContent).toMatchObject({ awaitingServer: true })
  })
})

describe('a download that stops receiving data', () => {
  const stallMs = downloadTiming.stallCheckInMs
  afterEach(() => {
    downloadTiming.stallCheckInMs = stallMs
  })

  it('checks back in as stalled instead of waiting forever', async () => {
    downloadTiming.stallCheckInMs = 150
    const browser = fakeBrowser()
    const tracker = new DownloadTracker(browser.domain as never)
    browser.fire('downloadWillBegin', {
      guid: 'g-stall',
      url: 'https://files.test/big.bin',
      suggestedFilename: 'big.bin',
    })
    browser.fire('downloadProgress', {
      guid: 'g-stall',
      state: 'inProgress',
      receivedBytes: 1000,
      totalBytes: 100000,
    })
    const waiting = tracker.waitForFinish('g-stall')
    const outcome = await Promise.race([
      waiting,
      Bun.sleep(2_000).then(() => 'still waiting' as const),
    ])
    expect(outcome).toMatchObject({ guid: 'g-stall', state: 'inProgress' })
  })

  it('keeps waiting while bytes keep arriving', async () => {
    downloadTiming.stallCheckInMs = 150
    const browser = fakeBrowser()
    const tracker = new DownloadTracker(browser.domain as never)
    browser.fire('downloadWillBegin', {
      guid: 'g-live',
      url: 'https://files.test/live.bin',
      suggestedFilename: 'live.bin',
    })
    let bytes = 0
    const feed = setInterval(() => {
      bytes += 100
      browser.fire('downloadProgress', {
        guid: 'g-live',
        state: 'inProgress',
        receivedBytes: bytes,
        totalBytes: 100000,
      })
    }, 40)
    setTimeout(() => {
      clearInterval(feed)
      browser.fire('downloadProgress', {
        guid: 'g-live',
        state: 'completed',
        receivedBytes: bytes,
        totalBytes: bytes,
      })
    }, 600)
    const finished = await tracker.waitForFinish('g-live')
    clearInterval(feed)
    expect(finished.state).toBe('completed')
  })

  it('waits again for new data when an already stalled download is waited for', async () => {
    downloadTiming.stallCheckInMs = 120
    const browser = fakeBrowser()
    const tracker = new DownloadTracker(browser.domain as never)
    browser.fire('downloadWillBegin', {
      guid: 'g-again',
      url: 'https://files.test/again.bin',
      suggestedFilename: 'again.bin',
    })
    const first = await tracker.waitForFinish('g-again')
    expect(first.state).toBe('inProgress')
    const startedAt = Date.now()
    const second = tracker.waitForFinish('g-again')
    setTimeout(
      () =>
        browser.fire('downloadProgress', {
          guid: 'g-again',
          state: 'inProgress',
          receivedBytes: 5,
          totalBytes: 10,
        }),
      60,
    )
    setTimeout(
      () =>
        browser.fire('downloadProgress', {
          guid: 'g-again',
          state: 'completed',
          receivedBytes: 10,
          totalBytes: 10,
          filePath: '/tmp/again.bin',
        }),
      180,
    )
    const outcome = await second
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(150)
    expect(outcome.state).toBe('completed')
  })

  it('downloads wait says the download stalled', async () => {
    downloadTiming.stallCheckInMs = 100
    const browser = fakeBrowser()
    const session = sessionWith(browser)
    const tracker = downloadsOf(session)
    if (!tracker) throw new Error('no tracker')
    browser.fire('downloadWillBegin', {
      guid: 'g-stuck',
      url: 'https://files.test/stuck.bin',
      suggestedFilename: 'stuck.bin',
    })
    const result = await executeTool(
      downloads,
      { action: 'wait', guid: 'g-stuck' },
      { session },
    )
    expect(textOf(result)).toContain('No data has arrived')
    expect(result.structuredContent).toMatchObject({
      stillDownloading: true,
      stalled: true,
    })
  })
})

describe('a click that downloads several files', () => {
  it('reports the other files with their guid and state', async () => {
    const browser = fakeBrowser()
    const files: Array<
      [string, string, 'completed' | 'inProgress' | 'canceled']
    > = [
      ['jan', 'jan.bin', 'completed'],
      ['feb', 'feb.bin', 'completed'],
      ['mar', 'mar.bin', 'inProgress'],
      ['apr', 'apr.bin', 'canceled'],
    ]
    const session = sessionWith(browser, () => {
      for (const [guid, name, state] of files) {
        browser.fire('downloadWillBegin', {
          guid,
          url: `https://files.test/${name}`,
          suggestedFilename: name,
        })
        browser.fire('downloadProgress', {
          guid,
          state,
          receivedBytes: 1,
          totalBytes: state === 'completed' ? 1 : 10,
          ...(state === 'completed' && { filePath: join(rooDir, name) }),
        })
      }
    })
    const tracker = downloadsOf(session)
    if (tracker) tracker.folderOfUser = async () => rooDir
    writeFileSync(join(rooDir, 'jan.bin'), 'jan')
    writeFileSync(join(rooDir, 'feb.bin'), 'feb')
    const result = await executeTool(
      download,
      { page: 1, ref: 'e1' },
      { session, callBudgetMs: 5_000 },
    )
    expect(result.isError).toBeFalsy()
    expect(textOf(result)).toContain('jan.bin')
    expect(textOf(result)).toContain('feb.bin')
    expect(textOf(result)).toContain('mar: "mar.bin"')
    expect(textOf(result)).toContain('inProgress')
    expect(textOf(result)).toContain('apr: "apr.bin" failed')
    expect(result.structuredContent).toMatchObject({
      filename: 'jan.bin',
      downloads: expect.arrayContaining([
        expect.objectContaining({
          guid: 'feb',
          filename: 'feb.bin',
          state: 'completed',
        }),
        expect.objectContaining({
          guid: 'mar',
          filename: 'mar.bin',
          state: 'inProgress',
        }),
        expect.objectContaining({
          guid: 'apr',
          filename: 'apr.bin',
          state: 'failed',
        }),
      ]),
    })
  })

  it('reports and claims only this agent’s own downloads', async () => {
    const browser = fakeBrowser()
    const causes = new Map<string, { by: string; agentId?: string }>([
      ['his', { by: 'user' }],
      ['theirs', { by: 'agent', agentId: 'other' }],
      ['mine', { by: 'agent', agentId: 'agent' }],
      ['also-mine', { by: 'agent', agentId: 'agent' }],
    ])
    const files = ['his', 'theirs', 'mine', 'also-mine']
    const session = sessionWith(browser, () => {
      for (const name of files) {
        browser.fire('downloadWillBegin', {
          guid: name,
          url: `https://files.test/${name}.bin`,
          suggestedFilename: `${name}.bin`,
        })
        browser.fire('downloadProgress', {
          guid: name,
          state: 'completed',
          receivedBytes: 1,
          totalBytes: 1,
          filePath: join(rooDir, `${name}.bin`),
        })
      }
    })
    Object.assign(session, {
      pages: { getInfo: () => ({}) },
      downloadCauses: {
        causeOf: async (guid: string) => causes.get(guid),
      },
    })
    const tracker = downloadsOf(session)
    if (tracker) tracker.folderOfUser = async () => rooDir
    const caller = { id: 'agent', label: 'agent run' }
    const result = await executeTool(
      download,
      { page: 1, ref: 'e1' },
      { session, caller, callBudgetMs: 5_000 },
    )
    expect(result.isError).toBeFalsy()
    expect(textOf(result)).toContain('mine.bin')
    expect(textOf(result)).toContain('also-mine.bin')
    expect(textOf(result)).not.toContain('his.bin')
    expect(textOf(result)).not.toContain('theirs.bin')
    expect(result.structuredContent).toMatchObject({
      downloads: [
        expect.objectContaining({
          guid: 'also-mine',
          filename: 'also-mine.bin',
        }),
      ],
    })
    const listed = await executeTool(
      downloads,
      { action: 'list' },
      { session, caller },
    )
    const lines = textOf(listed).split('\n')
    const lineOf = (name: string) =>
      lines.find((line) => line.includes(`${name}.bin`)) ?? ''
    expect(lineOf('his')).not.toContain('[collected]')
    expect(lineOf('theirs')).not.toContain('[collected]')
    expect(lineOf('also-mine')).toContain('[collected]')
  })

  it('leaves the other files uncollected when the first one fails', async () => {
    const browser = fakeBrowser()
    const causes = new Map<string, { by: string; agentId?: string }>([
      ['failed', { by: 'agent', agentId: 'agent' }],
      ['extra', { by: 'agent', agentId: 'agent' }],
    ])
    const session = sessionWith(browser, () => {
      browser.fire('downloadWillBegin', {
        guid: 'failed',
        url: 'https://files.test/failed.bin',
        suggestedFilename: 'failed.bin',
      })
      browser.fire('downloadProgress', {
        guid: 'failed',
        state: 'canceled',
        receivedBytes: 0,
        totalBytes: 0,
      })
      browser.fire('downloadWillBegin', {
        guid: 'extra',
        url: 'https://files.test/extra.bin',
        suggestedFilename: 'extra.bin',
      })
      browser.fire('downloadProgress', {
        guid: 'extra',
        state: 'completed',
        receivedBytes: 1,
        totalBytes: 1,
        filePath: join(rooDir, 'extra.bin'),
      })
    })
    Object.assign(session, {
      pages: { getInfo: () => ({}) },
      downloadCauses: {
        causeOf: async (guid: string) => causes.get(guid),
      },
    })
    const tracker = downloadsOf(session)
    if (tracker) tracker.folderOfUser = async () => rooDir
    const caller = { id: 'agent', label: 'agent run' }
    const result = await executeTool(
      download,
      { page: 1, ref: 'e1' },
      { session, caller, callBudgetMs: 5_000 },
    )
    expect(result.isError).toBe(true)
    const listed = await executeTool(
      downloads,
      { action: 'list' },
      { session, caller },
    )
    const extraLine = textOf(listed)
      .split('\n')
      .find((line) => line.includes('extra.bin'))
    expect(extraLine).toBeDefined()
    expect(extraLine ?? '').not.toContain('[collected]')
    const waited = await executeTool(
      downloads,
      { action: 'wait' },
      { session, caller, callBudgetMs: 5_000 },
    )
    expect(textOf(waited)).toContain('extra.bin')
  })
})

describe('a download that does not finish', () => {
  it('does not say it was canceled when the site or connection failed', async () => {
    const browser = fakeBrowser()
    const session = sessionWith(browser, () => {
      browser.fire('downloadWillBegin', {
        guid: 'g-fail',
        url: 'https://files.test/report.pdf',
        suggestedFilename: 'report.pdf',
      })
      browser.fire('downloadProgress', {
        guid: 'g-fail',
        state: 'canceled',
        receivedBytes: 0,
        totalBytes: 0,
      })
    })
    const result = await executeTool(
      download,
      { page: 1, ref: 'e1' },
      { session, callBudgetMs: 5_000 },
    )
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('the download did not finish')
    expect(textOf(result)).not.toContain('the download was canceled')
    const listed = await executeTool(downloads, { action: 'list' }, { session })
    expect(textOf(listed)).toContain('failed')
    expect(textOf(listed)).not.toContain('canceled')
    expect(listed.structuredContent).toMatchObject({
      downloads: [expect.objectContaining({ state: 'failed' })],
    })
    const waited = await executeTool(
      downloads,
      { action: 'wait', guid: 'g-fail' },
      { session },
    )
    expect(waited.structuredContent).toMatchObject({
      download: expect.objectContaining({ state: 'failed' }),
    })
  })

  it('still says canceled when Roo canceled it', async () => {
    const browser = fakeBrowser()
    const session = sessionWith(browser)
    await executeTool(downloads, { action: 'list' }, { session })
    browser.fire('downloadWillBegin', {
      guid: 'g-stop',
      url: 'https://files.test/a.bin',
      suggestedFilename: 'a.bin',
    })
    const canceled = await executeTool(
      downloads,
      { action: 'cancel', guid: 'g-stop' },
      { session },
    )
    expect(textOf(canceled)).toContain('Canceled download')
    browser.fire('downloadProgress', {
      guid: 'g-stop',
      state: 'canceled',
      receivedBytes: 0,
      totalBytes: 0,
    })
    const listed = await executeTool(downloads, { action: 'list' }, { session })
    expect(textOf(listed)).toContain('canceled')
    expect(textOf(listed)).not.toContain('failed')
  })
})

describe('a download behind a dialog', () => {
  function dialogSetup() {
    const browser = fakeBrowser()
    const dialogs = new Map<number, PendingDialog>()
    const listeners = new Set<(dialog: PendingDialog) => void>()
    const pageUi = {
      supported: true,
      pendingDialog: (pageId: number) => dialogs.get(pageId),
      onDialog: (pageId: number, listener: (dialog: PendingDialog) => void) => {
        const wrapped = (dialog: PendingDialog) => {
          if (dialog.pageId === pageId) listener(dialog)
        }
        listeners.add(wrapped)
        return () => listeners.delete(wrapped)
      },
    }
    const open = (pageId: number) => {
      const dialog: PendingDialog = {
        pageId,
        type: 'confirm',
        message: 'Download the report?',
        url: 'https://example.test/',
        hasBrowserHandler: false,
        openedAt: Date.now(),
      }
      dialogs.set(pageId, dialog)
      for (const listener of [...listeners]) listener(dialog)
    }
    const session = {
      ...sessionWith(browser),
      pageUi,
      input: (pageId: number) => ({
        click: () => {
          if (pageId === 1) {
            open(1)
            return new Promise<never>(() => {})
          }
          browser.fire('downloadWillBegin', {
            guid: 'other',
            url: 'https://example.test/other.bin',
            suggestedFilename: 'other.bin',
          })
          browser.fire('downloadProgress', {
            guid: 'other',
            state: 'completed',
            receivedBytes: 1,
            totalBytes: 1,
            filePath: join(rooDir, 'other.bin'),
          })
          return Promise.resolve()
        },
      }),
    } as unknown as BrowserSession
    return { browser, session, dialogs }
  }

  it('returns the dialog note with a since handle that finds the file', async () => {
    const { browser, session, dialogs } = dialogSetup()
    const result = await Promise.race([
      executeTool(
        download,
        { page: 1, ref: 'e1' },
        { session, callBudgetMs: 10_000 },
      ),
      Bun.sleep(1_000).then(() => undefined),
    ])
    expect(result).toBeDefined()
    if (!result) return
    expect(result.isError).toBeFalsy()
    expect(textOf(result)).toContain('Download the report?')
    expect(textOf(result)).toContain(
      'Answer it, then call `downloads` with action "wait" and since',
    )
    const structured = result.structuredContent as {
      dialogOpen?: boolean
      since?: unknown
    }
    expect(structured.dialogOpen).toBe(true)
    const since = structured.since as number
    expect(typeof since).toBe('number')
    expect(browser.calls.at(-1)?.params).toMatchObject({ behavior: 'default' })

    dialogs.delete(1)
    browser.fire('downloadWillBegin', {
      guid: 'report',
      url: 'https://example.test/ok?n=report',
      suggestedFilename: 'report.bin',
    })
    browser.fire('downloadProgress', {
      guid: 'report',
      state: 'completed',
      receivedBytes: 1,
      totalBytes: 1,
      filePath: join(rooDir, 'report.bin'),
    })
    const waited = await executeTool(
      downloads,
      { action: 'wait', since },
      { session, callBudgetMs: 2_000 },
    )
    expect(textOf(waited)).toContain('report.bin')
  })

  it('lets another download run while the dialog stays open', async () => {
    const { browser, session } = dialogSetup()
    const first = await executeTool(
      download,
      { page: 1, ref: 'e1' },
      { session, callBudgetMs: 10_000 },
    )
    expect(first.structuredContent).toMatchObject({ dialogOpen: true })
    const second = await Promise.race([
      executeTool(
        download,
        { page: 2, ref: 'e2' },
        { session, callBudgetMs: 10_000 },
      ),
      Bun.sleep(1_000).then(() => undefined),
    ])
    expect(second?.isError).toBeFalsy()
    expect(textOf(second ?? {})).toContain('other.bin')
    expect(browser.calls.at(-1)?.params).toMatchObject({ behavior: 'default' })
  })
})

describe('the download folder lane', () => {
  it('is free for another run once the first download has its folder', async () => {
    const browser = fakeBrowser()
    let clicks = 0
    const session = sessionWith(browser, () => {
      clicks++
      const guid = `lane-${clicks}`
      browser.fire('downloadWillBegin', {
        guid,
        url: `https://files.test/${guid}.bin`,
        suggestedFilename: `${guid}.bin`,
      })
      browser.fire('downloadProgress', {
        guid,
        state: clicks === 1 ? 'inProgress' : 'completed',
        receivedBytes: 10,
        totalBytes: clicks === 1 ? 1_000_000 : 10,
        ...(clicks === 2 && { filePath: join(rooDir, `${guid}.bin`) }),
      })
    })
    // The first download keeps going (or stalls) for a long time.
    const first = executeTool(download, { page: 1, ref: 'e1' }, { session })
    await Bun.sleep(20)
    const second = await Promise.race([
      executeTool(download, { page: 2, ref: 'e2' }, { session }),
      Bun.sleep(2_000).then(() => undefined),
    ])
    if (!second) throw new Error('the second download is still queued')
    expect(second.isError).toBeFalsy()
    expect(textOf(second)).toContain('lane-2.bin')
    browser.fire('downloadProgress', {
      guid: 'lane-1',
      state: 'completed',
      receivedBytes: 1_000_000,
      totalBytes: 1_000_000,
      filePath: join(rooDir, 'lane-1.bin'),
    })
    expect(textOf(await first)).toContain('lane-1.bin')
  })
})
