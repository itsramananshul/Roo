import { afterEach, describe, expect, it } from 'bun:test'
import type {
  PendingDialog,
  PendingNavigation,
} from '@roo/browser-core/core/page-ui'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { z } from 'zod/v4'
import { defineTool, executeTool, pageHoldGuard, textResult } from './framework'
import { answerDialogsOnOwnTab } from './page-ui-notes'
import { parkedWork, parkedWorkOf, parkKey } from './parked-work'

/** A page tracker that opens and closes dialogs on demand. */
function sessionWithDialogs() {
  const dialogs = new Map<number, PendingDialog>()
  const navigations = new Map<number, PendingNavigation>()
  const listeners = new Set<(dialog: PendingDialog) => void>()
  const pageChanges = new Set<(pageId: number) => void>()
  const pageUi = {
    onPageChange: (pageId: number, listener: () => void) => {
      const wrapped = (changed: number) => {
        if (changed === pageId) listener()
      }
      pageChanges.add(wrapped)
      return () => pageChanges.delete(wrapped)
    },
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
    changePage(pageId: number) {
      for (const listener of [...pageChanges]) listener(pageId)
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

  /** A tool held by a navigation that starts before or during the call. */
  async function heldByServer(readOnlyHint: boolean, during: boolean) {
    pageHoldGuard.navigationGraceMs = 60
    const browser = sessionWithDialogs()
    const go = () => browser.navigate(4, 'https://slow.test/add')
    if (!during) {
      go()
      await Bun.sleep(5)
    }
    const result = await executeTool(
      defineTool({
        name: 'page_work',
        description: 'test',
        input: z.object({ page: z.number().int() }).strict(),
        annotations: { readOnlyHint },
        handler: () => {
          if (during) go()
          return new Promise(() => {})
        },
      }),
      { page: 4 },
      { session: browser.session },
    )
    expect(text(result)).toContain('server has not answered')
    return text(result)
  }

  it('never asks to send a form again while its server is still answering', async () => {
    const shown = await heldByServer(false, true)
    expect(shown).toContain('Do not send this call again')
    expect(shown).toContain('snapshot')
    expect(shown).not.toContain('Repeat the call')
  })

  it('asks to look first when the page was already on its way elsewhere', async () => {
    const shown = await heldByServer(false, false)
    expect(shown).toContain('Before you send it again, check the page')
    expect(shown).not.toContain('Repeat the call')
  })

  it('lets a call that only reads be repeated', async () => {
    expect(await heldByServer(true, true)).toContain('Repeat the call')
  })

  it('does not advise reloading a page whose server never answered', async () => {
    const shown = await heldByServer(true, true)
    expect(shown).not.toContain('action="reload"')
    expect(shown).toContain('close the tab')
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
    // The page may only be slow: its work keeps running for a repeat.
    expect(seen.signal?.aborted).toBe(false)
    parkedWorkOf(browser.session).take(
      parkKey('page_work', 4, undefined, { page: 4 }),
    )
  })

  it('does not advise reloading a page stuck in a script', async () => {
    pageHoldGuard.busyProbeAfterMs = 20
    pageHoldGuard.busyGraceMs = 100
    const browser = sessionWithDialogs()
    busyPage(browser)
    const shown = text(
      await executeTool(
        pageWorkTool({}),
        { page: 4 },
        { session: browser.session },
      ),
    )
    expect(shown).toContain('page 4 has not responded')
    expect(shown).not.toContain('action="reload"')
    expect(shown).toContain('close the tab')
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

describe('a hold after the work is done never asks for the same call again', () => {
  const saved = { ...pageHoldGuard }
  afterEach(() => {
    Object.assign(pageHoldGuard, saved)
  })

  /** Clicks once per call; the look at the page after it never answers. */
  function clickedPage() {
    pageHoldGuard.busyProbeAfterMs = 10
    pageHoldGuard.busyGraceMs = 60
    pageHoldGuard.dialogGraceMs = 60
    pageHoldGuard.navigationGraceMs = 60
    const browser = sessionWithDialogs()
    Object.assign(browser.session, {
      observe: () => ({ diff: () => new Promise(() => {}) }),
    })
    const click = (during?: () => void) =>
      executeTool(
        defineTool({
          name: 'click',
          description: 'test',
          input: z.object({ page: z.number().int() }).strict(),
          handler: async (_args, _ctx, response) => {
            during?.()
            response.includeDiff(4)
            return textResult('ok (click)')
          },
        }),
        { page: 4 },
        { session: browser.session },
      )
    return { browser, click }
  }

  function expectNoRepeat(shown: string) {
    expect(shown).toContain('ok (click)')
    expect(shown).toContain('Do not send this call again')
    expect(shown).toContain('snapshot')
    expect(shown).not.toMatch(/repeat the (same )?call/i)
  }

  it('on a busy page', async () => {
    const { browser, click } = clickedPage()
    Object.assign(browser.session.pages, {
      getAttachedSession: () => ({
        Runtime: { evaluate: () => new Promise(() => {}) },
      }),
    })
    const shown = text(await click())
    expect(shown).toContain('has not responded')
    expectNoRepeat(shown)
  })

  it('on a silent server', async () => {
    const { browser, click } = clickedPage()
    const shown = text(
      await click(() => browser.navigate(4, 'https://slow.test/add')),
    )
    expect(shown).toContain('server has not answered')
    expectNoRepeat(shown)
  })
})

describe('a busy-page check-in keeps the work for the repeat call', () => {
  const saved = { ...pageHoldGuard }
  const savedParking = { ...parkedWork }
  afterEach(() => {
    Object.assign(pageHoldGuard, saved)
    Object.assign(parkedWork, savedParking)
  })

  /** A page that answers no probe, and a tool whose work ends when told. */
  function slowPage(readOnlyHint = true) {
    const browser = sessionWithDialogs()
    Object.assign(browser.session.pages, {
      getAttachedSession: () => ({
        Runtime: { evaluate: () => new Promise(() => {}) },
      }),
    })
    pageHoldGuard.busyProbeAfterMs = 10
    pageHoldGuard.busyGraceMs = 60
    const runs: AbortSignal[] = []
    let finish: (outcome: string | Error) => void = () => {}
    const tool = defineTool({
      name: 'slow_read',
      description: 'test',
      input: z.object({ page: z.number().int(), q: z.string() }).strict(),
      annotations: { readOnlyHint },
      handler: async (_args, ctx) => {
        runs.push(ctx.signal as AbortSignal)
        const outcome = await new Promise<string | Error>((resolve) => {
          finish = resolve
        })
        if (outcome instanceof Error) throw outcome
        return textResult(outcome)
      },
    })
    const call = (
      q = 'kettle',
      signal?: AbortSignal,
      stopSignal?: AbortSignal,
    ) =>
      executeTool(
        tool,
        { page: 4, q },
        {
          session: browser.session,
          ...(signal && { signal }),
          ...(stopSignal && { stopSignal }),
        },
      )
    /** Another call on `page`, one that acts on it. */
    const actOn = (page: number) =>
      executeTool(
        defineTool({
          name: 'click',
          description: 'test',
          input: z.object({ page: z.number().int() }).strict(),
          handler: async () => textResult('ok (click)'),
        }),
        { page },
        { session: browser.session },
      )
    return {
      browser,
      runs,
      call,
      actOn,
      finish: (o: string | Error) => finish(o),
    }
  }

  it('hands back, then the repeat returns the real result without redoing the work', async () => {
    const page = slowPage()
    const first = await page.call()
    expect(first.structuredContent).toMatchObject({ unresponsive: true })
    expect(text(first)).toContain('repeat the same call')
    const repeat = page.call()
    setTimeout(() => page.finish('found it'), 30)
    expect(text(await repeat)).toContain('found it')
    expect(page.runs).toHaveLength(1)
    expect(page.runs[0]?.aborted).toBe(false)
    // Done and handed out: a later identical call does the work afresh.
    void page.call()
    await Bun.sleep(5)
    expect(page.runs).toHaveLength(2)
  })

  it('hands out a result that arrived while nobody waited', async () => {
    const page = slowPage()
    await page.call()
    page.finish('arrived meanwhile')
    await Bun.sleep(5)
    expect(text(await page.call())).toContain('arrived meanwhile')
    expect(page.runs).toHaveLength(1)
  })

  it('gives the repeat the error the work ended with', async () => {
    const page = slowPage()
    await page.call()
    page.finish(new Error('CDP request timeout: Accessibility.getFullAXTree'))
    const repeat = await page.call()
    expect(repeat.isError).toBe(true)
    expect(text(repeat)).toContain('Accessibility.getFullAXTree')
    expect(page.runs).toHaveLength(1)
  })

  it('checks in again on every repeat while the page stays busy, and Stop ends the work', async () => {
    const page = slowPage()
    await page.call()
    const again = await page.call()
    expect(again.structuredContent).toMatchObject({ unresponsive: true })
    expect(page.runs).toHaveLength(1)
    const stop = new AbortController()
    const stopped = page.call('kettle', stop.signal)
    setTimeout(() => stop.abort(new Error('stopped by the user')), 20)
    await expect(stopped).rejects.toThrow('stopped by the user')
    expect(page.runs[0]?.aborted).toBe(true)
    expect(parkedWorkOf(page.browser.session).size).toBe(0)
  })

  it('ends work it handed back when the user presses Stop', async () => {
    const page = slowPage(false)
    const request = new AbortController()
    const run = new AbortController()
    await page.call('kettle', request.signal, run.signal)
    // The request is closed after every reply; the work goes on.
    request.abort()
    expect(page.runs[0]?.aborted).toBe(false)
    run.abort(new Error('stopped by the user'))
    expect(page.runs[0]?.aborted).toBe(true)
    expect(parkedWorkOf(page.browser.session).size).toBe(0)
  })

  it('drops the parked work when the page navigates, so no stale result is handed out', async () => {
    const page = slowPage()
    await page.call()
    page.browser.changePage(4)
    expect(page.runs[0]?.aborted).toBe(true)
    page.finish('from the old document')
    void page.call()
    await Bun.sleep(5)
    expect(page.runs).toHaveLength(2)
  })

  it('reads again when another call acted on the page in between', async () => {
    const page = slowPage()
    await page.call()
    page.finish('Free seat 4')
    await page.actOn(4)
    const again = page.call()
    await Bun.sleep(5)
    page.finish('Booked seat 4')
    expect(text(await again)).toContain('Booked seat 4')
    expect(page.runs).toHaveLength(2)
  })

  it('keeps what it read when the other call acted on another page', async () => {
    const page = slowPage()
    await page.call()
    page.finish('Free seat 4')
    await page.actOn(9)
    expect(text(await page.call())).toContain('Free seat 4')
    expect(page.runs).toHaveLength(1)
  })

  it('says that a repeated action was not done a second time', async () => {
    const page = slowPage(false)
    await page.call()
    page.finish('ok (click)')
    const repeat = text(await page.call())
    expect(repeat).toContain('ok (click)')
    expect(repeat).toContain('did not run it again')
    expect(page.runs).toHaveLength(1)
    // Sent once more, it is done once more.
    const second = page.call()
    await Bun.sleep(5)
    page.finish('ok (click)')
    expect(text(await second)).not.toContain('did not run it again')
    expect(page.runs).toHaveLength(2)
  })

  it('does not start an action over when the page navigated meanwhile', async () => {
    const page = slowPage(false)
    await page.call()
    page.browser.changePage(4)
    expect(page.runs[0]?.aborted).toBe(true)
    const repeat = await page.call()
    expect(text(repeat)).toContain('not run again')
    expect(page.runs).toHaveLength(1)
  })

  it('does not attach a call with other arguments, and expires unclaimed work', async () => {
    parkedWork.idleMs = 50
    const page = slowPage()
    await page.call('kettle')
    void page.call('toaster')
    await Bun.sleep(5)
    expect(page.runs).toHaveLength(2)
    // Both check in and park; nobody comes back for either.
    await Bun.sleep(400)
    expect(page.runs[0]?.aborted).toBe(true)
    expect(page.runs[1]?.aborted).toBe(true)
    expect(parkedWorkOf(page.browser.session).size).toBe(0)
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
