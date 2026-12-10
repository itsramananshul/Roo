import { afterEach, describe, expect, it } from 'bun:test'
import type {
  PendingDialog,
  PendingNavigation,
} from '@roo/browser-core/core/page-ui'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { z } from 'zod/v4'
import { defineTool, executeTool, pageHoldGuard, textResult } from './framework'
import { answerDialogsOnOwnTab } from './page-ui-notes'

/** A page tracker that opens and closes dialogs on demand. */
function sessionWithDialogs() {
  const dialogs = new Map<number, PendingDialog>()
  const navigations = new Map<number, PendingNavigation>()
  const listeners = new Set<(dialog: PendingDialog) => void>()
  const pageUi = {
    supported: true,
    pendingDialog: (pageId: number) => dialogs.get(pageId),
    pendingNavigation: (pageId: number) => navigations.get(pageId),
    onDialog: (pageId: number, listener: (dialog: PendingDialog) => void) => {
      const wrapped = (dialog: PendingDialog) => {
        if (dialog.pageId === pageId) listener(dialog)
      }
      listeners.add(wrapped)
      return () => listeners.delete(wrapped)
    },
  }
  const session = {
    pageUi,
    pages: { getInfo: () => ({ url: 'https://example.test/' }) },
  } as unknown as BrowserSession
  return {
    session,
    open(pageId: number, type: PendingDialog['type'] = 'alert') {
      const dialog: PendingDialog = {
        pageId,
        type,
        message: 'Are you sure?',
        url: 'https://example.test/',
        hasBrowserHandler: false,
        openedAt: Date.now(),
      }
      dialogs.set(pageId, dialog)
      for (const listener of [...listeners]) listener(dialog)
    },
    close(pageId: number) {
      dialogs.delete(pageId)
    },
    navigate(pageId: number, url: string) {
      navigations.set(pageId, { pageId, url, startedAt: Date.now() })
    },
    answered(pageId: number) {
      navigations.delete(pageId)
    },
  }
}

/** A page tool whose page work never answers while a dialog is up. */
function pageWorkTool(seen: { signal?: AbortSignal }, workMs?: number) {
  return defineTool({
    name: 'page_work',
    description: 'test',
    input: z.object({ page: z.number().int() }).strict(),
    handler: async (_args, ctx) => {
      seen.signal = ctx.signal
      if (workMs !== undefined) {
        await Bun.sleep(workMs)
        return textResult('finished')
      }
      return new Promise(() => {})
    },
  })
}

const text = (result: { content: Array<{ type: string; text?: string }> }) =>
  result.content.map((item) => item.text ?? '').join('\n')

describe('executeTool returns when a dialog pauses the page', () => {
  const saved = { ...pageHoldGuard }
  afterEach(() => {
    Object.assign(pageHoldGuard, saved)
  })

  it('hands the call back with the dialog instead of hanging', async () => {
    pageHoldGuard.dialogGraceMs = 50
    const browser = sessionWithDialogs()
    const seen: { signal?: AbortSignal } = {}
    const call = executeTool(
      pageWorkTool(seen),
      { page: 4 },
      {
        session: browser.session,
      },
    )
    setTimeout(() => browser.open(4, 'confirm'), 20)
    const result = await Promise.race([
      call,
      Bun.sleep(2_000).then(() => undefined),
    ])
    expect(result).toBeDefined()
    if (!result) return
    expect(text(result)).toContain('page 4 opened a dialog')
    expect(text(result)).toContain('Are you sure?')
    expect(result.structuredContent).toMatchObject({ dialogOpen: true })
    // The abandoned work is told to stop.
    expect(seen.signal?.aborted).toBe(true)
  })

  it('also returns for a dialog that was already open', async () => {
    pageHoldGuard.dialogGraceMs = 50
    const browser = sessionWithDialogs()
    browser.open(4)
    const result = await Promise.race([
      executeTool(pageWorkTool({}), { page: 4 }, { session: browser.session }),
      Bun.sleep(2_000).then(() => undefined),
    ])
    expect(result?.structuredContent).toMatchObject({ dialogOpen: true })
  })

  it('leaves calls alone when the dialog is answered in time or is on another page', async () => {
    pageHoldGuard.dialogGraceMs = 80
    const browser = sessionWithDialogs()
    const call = executeTool(
      pageWorkTool({}, 200),
      { page: 4 },
      {
        session: browser.session,
      },
    )
    setTimeout(() => browser.open(4), 10)
    setTimeout(() => browser.close(4), 40)
    setTimeout(() => browser.open(9), 20)
    const result = await call
    expect(text(result)).toContain('finished')
  })
})

describe('executeTool returns when the page waits on a silent server', () => {
  const saved = { ...pageHoldGuard }
  afterEach(() => {
    Object.assign(pageHoldGuard, saved)
  })

  it('hands the call back while a navigation goes unanswered', async () => {
    pageHoldGuard.navigationGraceMs = 100
    const browser = sessionWithDialogs()
    browser.navigate(4, 'https://down.test/')
    const result = await Promise.race([
      executeTool(pageWorkTool({}), { page: 4 }, { session: browser.session }),
      Bun.sleep(2_000).then(() => undefined),
    ])
    if (!result) throw new Error('the call is still waiting')
    expect(text(result)).toContain('server has not answered')
    expect(result.structuredContent).toMatchObject({
      awaitingServer: true,
      url: 'https://down.test/',
    })
  })

  it('lets the call finish when the server answers in time, and leaves navigate alone', async () => {
    pageHoldGuard.navigationGraceMs = 100
    const browser = sessionWithDialogs()
    browser.navigate(4, 'https://slow.test/')
    setTimeout(() => browser.answered(4), 40)
    const result = await executeTool(
      pageWorkTool({}, 200),
      { page: 4 },
      {
        session: browser.session,
      },
    )
    expect(text(result)).toContain('finished')
  })
})

describe('executeTool returns when the page main thread stays busy', () => {
  const saved = { ...pageHoldGuard }
  afterEach(() => {
    Object.assign(pageHoldGuard, saved)
  })

  /** A page whose Runtime.evaluate probes answer only while `free` is true. */
  function busyPage(browser: ReturnType<typeof sessionWithDialogs>) {
    const state = { free: false, probes: 0 }
    const waiting: Array<() => void> = []
    const page = {
      Runtime: {
        evaluate: () => {
          state.probes++
          return new Promise<void>((resolve) => {
            if (state.free) resolve()
            else waiting.push(resolve)
          })
        },
      },
    }
    Object.assign(browser.session.pages, { getAttachedSession: () => page })
    return {
      state,
      release() {
        state.free = true
        for (const resolve of waiting.splice(0)) resolve()
      },
    }
  }

  it('hands the call back once the page stops answering, instead of waiting out CDP timeouts', async () => {
    pageHoldGuard.busyProbeAfterMs = 20
    pageHoldGuard.busyGraceMs = 100
    const browser = sessionWithDialogs()
    const page = busyPage(browser)
    const seen: { signal?: AbortSignal } = {}
    const result = await Promise.race([
      executeTool(
        pageWorkTool(seen),
        { page: 4 },
        { session: browser.session },
      ),
      Bun.sleep(2_000).then(() => undefined),
    ])
    if (!result) throw new Error('the call is still waiting')
    expect(text(result)).toContain('page 4 has not responded')
    expect(result.structuredContent).toMatchObject({ unresponsive: true })
    expect(page.state.probes).toBe(1)
    expect(seen.signal?.aborted).toBe(true)
  })

  it('lets slow work finish on a page that keeps answering, and never probes for evaluate', async () => {
    pageHoldGuard.busyProbeAfterMs = 20
    pageHoldGuard.busyGraceMs = 60
    const browser = sessionWithDialogs()
    const page = busyPage(browser)
    page.release()
    const slow = await executeTool(
      pageWorkTool({}, 300),
      { page: 4 },
      { session: browser.session },
    )
    expect(text(slow)).toContain('finished')
    expect(page.state.probes).toBeGreaterThan(1)

    const stuck = busyPage(browser)
    const evaluate = defineTool({
      name: 'evaluate',
      description: 'test',
      input: z.object({ page: z.number().int() }).strict(),
      handler: async () => {
        await Bun.sleep(300)
        return textResult('script done')
      },
    })
    const result = await executeTool(
      evaluate,
      { page: 4 },
      { session: browser.session },
    )
    expect(text(result)).toContain('script done')
    expect(stuck.state.probes).toBe(0)
  })
})

describe('answerDialogsOnOwnTab', () => {
  it('answers dialogs on a tab nobody watches, already open or new', async () => {
    const browser = sessionWithDialogs()
    const answers: boolean[] = []
    Object.assign(browser.session.pages, {
      getSession: async () => ({
        session: {
          Page: {
            handleJavaScriptDialog: async ({ accept }: { accept: boolean }) => {
              answers.push(accept)
            },
          },
        },
      }),
    })
    browser.open(5, 'alert')
    const release = answerDialogsOnOwnTab(browser.session, 5)
    browser.open(5, 'confirm')
    browser.open(6, 'alert')
    await Bun.sleep(10)
    release()
    browser.open(5, 'beforeunload')
    await Bun.sleep(10)
    // The alert is accepted, the confirm dismissed; another tab and
    // dialogs after release are left alone.
    expect(answers).toEqual([true, false])
  })
})
