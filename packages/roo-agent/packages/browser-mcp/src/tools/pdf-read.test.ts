import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { getToolOutputDir } from '../tool-output-dir'
import { executeTool } from './framework'
import {
  createBrowserOutputFileAccess,
  withBrowserOutputFileAccess,
} from './output-file'
import { setOwnServerPort } from './own-file'
import { looksLikePdf, PDF_READ_LIMITS, pdf_read } from './pdf-read'

async function samplePdf(lines: string[]): Promise<Uint8Array> {
  const document = await PDFDocument.create()
  const font = await document.embedFont(StandardFonts.Helvetica)
  const page = document.addPage([600, 800])
  lines.forEach((line, index) => {
    page.drawText(line, { x: 40, y: 760 - index * 18, size: 12, font })
  })
  return await document.save()
}

interface FetchReply {
  ok: boolean
  status: number
  contentType: string
  size: number
  base64?: string
  finalUrl?: string
  error?: string
}

function fakeBrowser(
  reply: (url: string) => FetchReply,
  options: {
    locationHref?: string
    navigate?: (url: string) => Promise<Record<string, unknown> | undefined>
  } = {},
) {
  const fetched: string[] = []
  const created: string[] = []
  const closed: number[] = []
  const navigated: string[] = []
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
  let locationHref = 'https://intranet.test/report.pdf'
  const pageSession = {
    Page: {
      setDownloadBehavior: async ({ behavior }: { behavior: string }) => {
        pageBehaviors.push(behavior)
      },
      navigate: async ({ url }: { url: string }) => {
        navigated.push(url)
        const custom = await options.navigate?.(url)
        if (custom) {
          if (!custom.isDownload && !custom.errorText) {
            locationHref = options.locationHref ?? url
          }
          return custom
        }
        locationHref = options.locationHref ?? url
        return { frameId: 'frame' }
      },
    },
    Runtime: {
      evaluate: async ({ expression }: { expression: string }) => {
        if (expression === 'document.readyState') {
          return { result: { value: 'complete' } }
        }
        if (expression === 'location.href') {
          return { result: { value: locationHref } }
        }
        const url = /fetch\(("[^"]*")/.exec(expression)?.[1]
        if (!url) throw new Error(`unexpected expression: ${expression}`)
        const target = JSON.parse(url) as string
        fetched.push(target)
        return { result: { value: reply(target) } }
      },
    },
  }
  const info = (pageId: number, tabId: number, targetId: string) => ({
    pageId,
    tabId,
    targetId,
    url: 'https://intranet.test/report.pdf',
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
      }),
      refresh: async () => ({ url: 'https://intranet.test/report.pdf' }),
      getInfo: (pageId: number) =>
        pageId === 9 ? info(9, 109, 'target-9') : undefined,
      getInfoByTarget: (targetId: string) =>
        targetId === 'target-9'
          ? info(9, 109, 'target-9')
          : targetId === 'other-tab'
            ? info(4, 44, 'other-tab')
            : undefined,
      getTabId: () => 109,
      close: async (pageId: number) => {
        closed.push(pageId)
      },
    },
  } as unknown as BrowserSession
  return {
    session,
    fetched,
    created,
    closed,
    navigated,
    fire,
    canceled,
    behaviorCalls,
    pageBehaviors,
  }
}

function ok(bytes: Uint8Array, url: string): FetchReply {
  return {
    ok: true,
    status: 200,
    contentType: 'application/pdf',
    size: bytes.byteLength,
    base64: Buffer.from(bytes).toString('base64'),
    finalUrl: url,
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
  rooDir = mkdtempSync(join(tmpdir(), 'pdf-read-test-'))
  process.env.ROO_DIR = rooDir
})
afterEach(() => {
  setOwnServerPort(undefined)
  if (previousDir === undefined) delete process.env.ROO_DIR
  else process.env.ROO_DIR = previousDir
  rmSync(rooDir, { recursive: true, force: true })
})

describe('pdf_read', () => {
  it("reads the PDF an open tab shows, fetched inside that tab's session", async () => {
    const bytes = await samplePdf(['Quarterly report', 'Revenue grew 12%'])
    const browser = fakeBrowser((url) => ok(bytes, url))

    const result = await executeTool(
      pdf_read,
      { page: 4 },
      { session: browser.session },
    )

    expect(result.isError).toBeUndefined()
    expect(browser.fetched).toEqual(['https://intranet.test/report.pdf'])
    expect(browser.created).toEqual([])
    const text = textOf(result)
    expect(text).toContain('Source: https://intranet.test/report.pdf')
    expect(text).toContain('Quarterly report')
    expect(text).toContain('Revenue grew 12%')
    const structured = result.structuredContent as {
      path: string
      pageCount: number
    }
    expect(structured.pageCount).toBe(1)
    expect(existsSync(structured.path)).toBe(true)
  })

  it('opens a URL in a background tab with the user session and closes it', async () => {
    const bytes = await samplePdf(['Invoice 42', 'Amount due: 120.00 USD'])
    const browser = fakeBrowser((url) => ok(bytes, url))

    const result = await executeTool(
      pdf_read,
      { url: 'https://billing.test/invoice-42.pdf' },
      { session: browser.session },
    )

    expect(textOf(result)).toContain('Invoice 42')
    expect(browser.created).toEqual(['about:blank'])
    expect(browser.navigated).toEqual(['https://billing.test/invoice-42.pdf'])
    expect(browser.closed).toEqual([9])
  })

  it('cancels only its hidden tab download and still reads a PDF sent as an attachment', async () => {
    const bytes = await samplePdf(['Attached invoice', 'Total 500 USD'])
    let navigations = 0
    let browser: ReturnType<typeof fakeBrowser>
    browser = fakeBrowser((url) => ok(bytes, url), {
      navigate: async (url) => {
        navigations++
        if (navigations === 1) {
          browser.fire('downloadWillBegin', {
            guid: 'other',
            frameId: 'other-tab',
            url,
          })
          browser.fire('downloadWillBegin', {
            guid: 'own',
            frameId: 'target-9',
            url,
          })
          return { isDownload: true }
        }
        return undefined
      },
    })
    const result = await executeTool(
      pdf_read,
      { url: 'https://billing.test/attachment.pdf' },
      { session: browser.session },
    )
    expect(result.isError).toBeFalsy()
    expect(textOf(result)).toContain('Attached invoice')
    expect(browser.navigated).toEqual([
      'https://billing.test/attachment.pdf',
      'https://billing.test/',
    ])
    expect(browser.canceled).toEqual(['own'])
    expect(browser.pageBehaviors).toEqual([])
    expect(
      browser.behaviorCalls.every((call) => call.behavior === 'default'),
    ).toBe(true)
  })

  it('stops watching downloads after a failed read', async () => {
    const browser = fakeBrowser(
      () => ({ ok: false, status: 403, contentType: '', size: 0 }),
      {
        navigate: async () => {
          throw new Error('navigation failed')
        },
      },
    )
    const result = await executeTool(
      pdf_read,
      { url: 'https://billing.test/private.pdf' },
      { session: browser.session },
    )
    expect(result.isError).toBe(true)
    expect(browser.pageBehaviors).toEqual([])
    browser.fire('downloadWillBegin', {
      guid: 'late',
      frameId: 'target-9',
      url: 'https://billing.test/private.pdf',
    })
    await Bun.sleep(0)
    expect(browser.canceled).toEqual([])
  })

  it('uses the tab final address when a signed-in link forwards to a file server', async () => {
    const bytes = await samplePdf(['Signed invoice for Ada'])
    const final = 'https://files.test/signed.pdf?token=abc'
    const html = new TextEncoder().encode('<html>Sign in</html>')
    const browser = fakeBrowser(
      (url) => (url === final ? ok(bytes, url) : ok(html, url)),
      { locationHref: final },
    )

    const result = await executeTool(
      pdf_read,
      { url: 'https://app.test/redir' },
      { session: browser.session },
    )

    expect(result.isError).toBeFalsy()
    expect(textOf(result)).toContain('Signed invoice for Ada')
    expect(browser.fetched).toEqual([final])
  }, 120_000)

  it("reads a PDF of Roo's own from disk, not with a fetch in its tab", async () => {
    setOwnServerPort(9105)
    const path = join(await getToolOutputDir(), 'made here.pdf')
    writeFileSync(path, await samplePdf(['Made by Roo']))
    const refused = () => ({ ok: false, status: 403, contentType: '', size: 0 })
    const browser = fakeBrowser(refused)
    const url = `http://127.0.0.1:9105/files/raw?${new URLSearchParams({ path })}`

    const result = await executeTool(
      pdf_read,
      { page: 4, url },
      { session: browser.session },
    )

    expect(textOf(result)).toContain('Made by Roo')
    expect(result.structuredContent).toMatchObject({ url })
    expect(browser.fetched).toEqual([])
  }, 120_000)

  it('does not read a PDF that another conversation made', async () => {
    setOwnServerPort(9105)
    const path = join(await getToolOutputDir(), 'made elsewhere.pdf')
    writeFileSync(path, await samplePdf(['Private']))
    const browser = fakeBrowser(() => ({
      ok: false,
      status: 403,
      contentType: '',
      size: 0,
    }))
    const url = `http://127.0.0.1:9105/files/raw?${new URLSearchParams({ path })}`
    for (const args of [{ page: 4, url }, { url }]) {
      const result = await withBrowserOutputFileAccess(
        createBrowserOutputFileAccess(),
        () => executeTool(pdf_read, args, { session: browser.session }),
      )
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('not produced in this conversation')
    }
  })

  it('refuses a response that is not a PDF', async () => {
    const html = new TextEncoder().encode('<html>Sign in</html>')
    const browser = fakeBrowser((url) => ok(html, url))
    const result = await executeTool(
      pdf_read,
      { page: 4 },
      { session: browser.session },
    )
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('did not return a PDF')
  })

  it('reports a PDF over the size cap instead of reading it', async () => {
    const browser = fakeBrowser(() => ({
      ok: false,
      status: 200,
      contentType: 'application/pdf',
      size: PDF_READ_LIMITS.MAX_BYTES + 1,
      error: 'too large',
    }))
    const result = await executeTool(
      pdf_read,
      { page: 4 },
      { session: browser.session },
    )
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('pdf_read handles up to 25 MB')
  })

  it('needs a page or a url', async () => {
    const browser = fakeBrowser(() => ({
      ok: false,
      status: 0,
      contentType: '',
      size: 0,
    }))
    const result = await executeTool(pdf_read, {}, { session: browser.session })
    expect(textOf(result)).toContain('give page, url, or both')
  })

  it('recognizes a PDF header', () => {
    expect(looksLikePdf(new TextEncoder().encode('%PDF-1.7\n...'))).toBe(true)
    expect(looksLikePdf(new TextEncoder().encode('<!doctype html>'))).toBe(
      false,
    )
  })
})
