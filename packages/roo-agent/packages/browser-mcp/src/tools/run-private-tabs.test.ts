import { describe, expect, it } from 'bun:test'
import type { CdpConnection } from '@roo/browser-core/core/connection'
import { BrowserSession } from '@roo/browser-core/core/session'
import { createProtocolApi } from '@roo/cdp-protocol/create-api'
import { executeTool } from './framework'
import { run } from './run'

/**
 * The real `run` tool and browser session on a connection that, as a worst
 * case, answers browser-wide commands on a page's own session too.
 */

const tab = (id: number, isPrivate: boolean) => ({
  tabId: id,
  targetId: `t${id}`,
  url: isPrivate ? 'https://secret.example/' : `https://normal${id}.example/`,
  title: isPrivate ? 'SECRET' : 'Normal',
  isActive: true,
  isLoading: false,
  loadProgress: 1,
  isPinned: false,
  isHidden: false,
  windowId: isPrivate ? 2 : 1,
  index: 0,
  browserContextId: 'Default',
  ...(!isPrivate && { browserProfileId: 'p' }),
})

function browser(tabs: Array<ReturnType<typeof tab>>) {
  const sent: string[] = []
  const listeners: Array<{
    event: string
    handler: (params: unknown, sessionId: string) => void
  }> = []
  const send = async (
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<unknown> => {
    sent.push(`${sessionId ?? 'root'} ${method}`)
    switch (method) {
      case 'Browser.getTabs':
        return { tabs }
      case 'Browser.getActiveTab':
        return { tab: tabs.at(-1) }
      case 'Browser.getTabInfo':
        return { tab: tabs.find((entry) => entry.tabId === params.tabId) }
      case 'Browser.getVersion':
        return { product: 'Roo' }
      case 'Target.getTargets':
        return {
          targetInfos: tabs.map(({ targetId, url }) => ({ targetId, url })),
        }
      case 'Target.attachToTarget':
        return { sessionId: `s-${params.targetId}` }
      case 'Page.getLayoutMetrics':
        return { cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } }
      case 'Page.getFrameTree':
        return {
          frameTree: { frame: { id: 'f', loaderId: 'l', url: 'https://x/' } },
        }
      case 'Runtime.evaluate':
        return { result: { value: `evaluated in ${sessionId}` } }
      case 'Test.openPrivateTab':
        tabs.push(tab(22, true))
        return {}
      case 'Test.emit':
        for (const { sessionId: from } of [
          { sessionId: 's-t11' },
          { sessionId: 's-t22' },
          { sessionId: 'frame-of-someone' },
        ]) {
          for (const { event, handler } of [...listeners]) {
            if (/^(Page|Browser)\./.test(event)) handler({ from }, from)
          }
        }
        return {}
      default:
        return {}
    }
  }
  const on = (
    event: string,
    handler: (params: unknown, sessionId: string) => void,
  ) => {
    const entry = { event, handler }
    listeners.push(entry)
    return () => void listeners.splice(listeners.indexOf(entry), 1)
  }
  const connection = {
    ...createProtocolApi((method, params) => send(method, params), on),
    session: (id: string) =>
      createProtocolApi((method, params) => send(method, params, id), on),
    rawSend: send,
    rawSendJson: (method: string, json: string, id?: string) =>
      send(method, JSON.parse(json), id),
    isConnected: () => true,
    connectionEpoch: () => 1,
    onSessionEvent: on,
  } as unknown as CdpConnection
  return { session: new BrowserSession(connection), sent }
}

async function script(code: string, tabs = [tab(11, false), tab(22, true)]) {
  const { session, sent } = browser(tabs)
  const result = await executeTool(
    run,
    { code: `await browser.pages.list();\n${code}`, timeout: 5_000 },
    {
      session,
      caller: { id: 'mcp:1', label: 'client' },
      defaultWindowId: 1,
    },
  )
  return { text: JSON.stringify(result), isError: result.isError, sent }
}

describe('a script while a private tab is open', () => {
  for (const code of [
    'return await browser.observe(1).pages.list()',
    'return await browser.nav(1).pages.list()',
    'return await browser.input(1).pages.list()',
    'return await browser.input(1).observer.pages.list()',
    'return await browser.observe(1).frames.cdp.Browser.getTabs()',
    `return await browser.cdpJsonForPage(1, 'Browser.getTabs', '{}')`,
    `return await browser.cdpJsonForPage(1, 'Target.getTargets', '{}')`,
    'return await (await browser.pages.getSession(1)).session.Browser.getTabs()',
    'return await (await browser.pages.getSession(1)).session.Target.getTargets()',
    'await browser.pages.getSession(1); return await browser.pages.getAttachedSession(1).Target.getTargets()',
    'return await (await browser.observe(1).frameSession()).Browser.getTabs()',
    'return await (await browser.input(1).pageSession()).Browser.getTabs()',
    'return await new Promise((done) => browser.input(1).withPageSessionRetry((page) => page.Browser.getTabs().then(done, done)))',
  ]) {
    it(`does not learn of it: ${code}`, async () => {
      const { text } = await script(code)
      expect(text).not.toContain('secret.example')
      expect(text).not.toContain('SECRET')
    })
  }

  it('neither pictures nor closes it through a page object', async () => {
    const { isError, sent } = await script(
      'const { pages } = browser.observe(1); await pages.close(2)',
    )
    expect(isError).toBe(true)
    expect(sent.join()).not.toContain('Browser.closeTab')
    const picture = await script(
      'await (await browser.observe(1).pages.getSession(2)).session.Page.captureScreenshot({})',
    )
    expect(picture.isError).toBe(true)
    expect(picture.sent.join()).not.toContain('Page.captureScreenshot')
  })

  it('hears of what happens in its own tab only', async () => {
    const listenTo = (subscribe: string) => `
      const { session } = await browser.pages.getSession(1)
      const seen = []
      session.${subscribe}, (params) => seen.push(params.from))
      await browser.cdp('Test.emit')
      await new Promise((resolve) => setTimeout(resolve, 50))
      return seen`
    const code = listenTo(`Page.on('frameNavigated'`)
    expect((await script(code)).text).toContain('s-t11')
    expect((await script(code)).text).not.toContain('s-t22')
    expect((await script(code)).text).not.toContain('frame-of-someone')
    const all = await script(code, [tab(11, false)])
    expect(all.text).toContain('frame-of-someone')

    const downloads = listenTo(`Browser.on('downloadWillBegin'`)
    expect((await script(downloads)).text).not.toContain('s-t')
    const everyDownload = await script(downloads, [tab(11, false)])
    expect(everyDownload.text).toContain('frame-of-someone')
    const openedMeanwhile = downloads.replace(
      `await browser.cdp('Test.emit')`,
      `await browser.cdp('Test.openPrivateTab'); await browser.cdp('Test.emit')`,
    )
    const later = await script(openedMeanwhile, [tab(11, false)])
    expect(later.text).not.toContain('frame-of-someone')
    expect(later.sent.join()).toContain('Test.openPrivateTab')
  })

  // What scripts usually do has to work the same with a private tab open.
  for (const [code, expected] of [
    [
      `const { session, sessionId } = await browser.pages.getSession(1)
       const { result } = await session.Runtime.evaluate({ expression: '1' })
       return [sessionId, result.value]`,
      'evaluated in s-t11',
    ],
    [
      `await browser.pages.getSession(1)
       return (await browser.pages.getAttachedSession(1).Runtime.evaluate({})).result.value`,
      'evaluated in s-t11',
    ],
    [
      `return await browser.cdpJsonForPage(1, 'Runtime.evaluate', '{}')`,
      'evaluated in s-t11',
    ],
    [
      `return (await browser.pages.getSession(1)).session.Browser.getVersion()`,
      'Roo',
    ],
    [
      `const { text, refs } = await browser.observe(1).snapshot()
       return [typeof text, refs.byRef.size, browser.observe(1).lastRefs.byRef.size]`,
      'string',
    ],
    [
      `return (await (await browser.observe(1).frameSession()).Runtime.evaluate({})).result.value`,
      'evaluated in s-t11',
    ],
    [
      `await browser.input(1).press('Enter'); await browser.input(1).scroll('down', 1); return 'pressed'`,
      'pressed',
    ],
    [
      `return (await browser.nav(1).goto('https://a.example/', { returnAfterMs: 50 })).readyState ?? 'loaded'`,
      'ok',
    ],
  ] as const) {
    for (const tabs of [[tab(11, false), tab(22, true)], [tab(11, false)]]) {
      it(`${tabs.length === 2 ? 'with' : 'without'} it, works: ${code.trim().slice(0, 60)}`, async () => {
        const { text, isError } = await script(code, tabs)
        expect(text).toContain(expected)
        expect(isError).toBeFalsy()
      })
    }
  }

  it('leaves everything within reach when no private tab is open', async () => {
    for (const code of [
      'return await (await browser.pages.getSession(1)).session.Target.getTargets()',
      `return await browser.cdpJsonForPage(1, 'Browser.getTabs', '{}')`,
      'return await browser.observe(1).pages.list()',
    ]) {
      const { text } = await script(code, [tab(11, false)])
      expect(text).toContain('normal11.example')
    }
  })
})
