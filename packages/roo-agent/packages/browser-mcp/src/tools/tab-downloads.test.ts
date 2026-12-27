import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { downloadsOf } from './downloads-tracker'
import { watchTabDownloads } from './tab-downloads'

type Handler = (event: Record<string, unknown>) => void

interface Page {
  pageId: number
  tabId?: number
  targetId?: string
}

function fakeSession(options: {
  info?: (pageId: number) => Page | undefined
  getSessionTarget?: string
  getInfoByTarget?: (targetId: string) => Page | undefined
  frames?: Record<string, { targetId?: string; tabId?: number } | undefined>
  popups?: Array<{
    targetId?: string
    openerPageId?: number
    openerTargetId?: string
  }>
}) {
  const handlers = new Map<string, Handler[]>()
  const canceled: string[] = []
  const behaviors: Array<{ behavior?: string; eventsEnabled?: boolean }> = []
  const protocol = {
    Browser: {
      on: (event: string, handler: Handler) => {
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
        behaviors.push(params)
      },
      cancelDownload: async ({ guid }: { guid: string }) => {
        canceled.push(guid)
      },
    },
  }
  const session = {
    protocol,
    connectionEpoch: () => 0,
    pageUi: { supported: true, recentPopups: () => options.popups ?? [] },
    pageOfFrame: async (frameId: string) => options.frames?.[frameId],
    pages: {
      getInfo: (pageId: number) => options.info?.(pageId),
      getInfoByTarget: (targetId: string) =>
        options.getInfoByTarget?.(targetId),
      getSession: async () => ({
        targetId: options.getSessionTarget,
      }),
    },
  } as unknown as BrowserSession
  return {
    session,
    behaviors,
    canceled,
    fire: (event: string, payload: Record<string, unknown>) => {
      for (const handler of [...(handlers.get(event) ?? [])]) handler(payload)
    },
    listenerCount: (event: string) => handlers.get(event)?.length ?? 0,
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('watchTabDownloads', () => {
  it('cancels the watched tab, its frames and no other tab or unknown download', async () => {
    const browser = fakeSession({
      info: (pageId) =>
        pageId === 7 ? { pageId: 7, tabId: 70, targetId: 'hidden' } : undefined,
      frames: {
        'hidden-frame': { targetId: 'hidden', tabId: 70 },
        'other-frame': { targetId: 'other', tabId: 44 },
      },
    })
    const stop = await watchTabDownloads(browser.session, 7)
    browser.fire('downloadWillBegin', {
      guid: 'hidden-main',
      frameId: 'hidden',
      url: 'https://example.test/file.bin',
    })
    browser.fire('downloadWillBegin', {
      guid: 'hidden-frame',
      frameId: 'hidden-frame',
      url: 'https://example.test/file.bin',
    })
    browser.fire('downloadWillBegin', {
      guid: 'other-main',
      frameId: 'other',
      url: 'https://example.test/file.bin',
    })
    browser.fire('downloadWillBegin', {
      guid: 'other-frame',
      frameId: 'other-frame',
      url: 'https://example.test/file.bin',
    })
    browser.fire('downloadWillBegin', {
      guid: 'no-frame',
      url: 'https://example.test/file.bin',
    })
    await settle()
    expect(browser.canceled.sort()).toEqual(['hidden-frame', 'hidden-main'])
    expect(browser.behaviors.every((call) => call.behavior === 'default')).toBe(
      true,
    )
    await stop()
  })

  it('cancels a pop-up of the watched tab, also after the tab is gone', async () => {
    let closed = false
    const browser = fakeSession({
      info: (pageId) =>
        !closed && pageId === 7
          ? { pageId: 7, tabId: 70, targetId: 'hidden' }
          : undefined,
      frames: {
        'popup-frame': { targetId: 'popup', tabId: 74 },
      },
      popups: [
        {
          targetId: 'popup',
          openerPageId: 7,
          openerTargetId: 'hidden',
        },
      ],
    })
    const stop = await watchTabDownloads(browser.session, 7)
    closed = true
    browser.fire('downloadWillBegin', {
      guid: 'popup-main',
      frameId: 'popup',
      url: 'https://example.test/file.bin',
    })
    browser.fire('downloadWillBegin', {
      guid: 'popup-frame',
      frameId: 'popup-frame',
      url: 'https://example.test/file.bin',
    })
    await settle()
    expect(browser.canceled.sort()).toEqual(['popup-frame', 'popup-main'])
    await stop()
  })

  it('cancels a late download after its own tab has closed', async () => {
    let closed = false
    const browser = fakeSession({
      info: (pageId) =>
        !closed && pageId === 7
          ? { pageId: 7, tabId: 70, targetId: 'hidden' }
          : undefined,
      getSessionTarget: 'hidden',
    })
    const stop = await watchTabDownloads(browser.session, 7)
    closed = true
    browser.fire('downloadWillBegin', {
      guid: 'late',
      frameId: 'hidden',
      url: 'https://example.test/file.bin',
    })
    await settle()
    expect(browser.canceled).toEqual(['late'])
    await stop()
  })

  it('cancels a download reported just after the read ends, then removes its listener', async () => {
    const browser = fakeSession({
      info: (pageId) =>
        pageId === 7 ? { pageId: 7, tabId: 70, targetId: 'hidden' } : undefined,
    })
    const stop = await watchTabDownloads(browser.session, 7)
    const countBefore = browser.listenerCount('downloadWillBegin')
    const stopping = stop()
    browser.fire('downloadWillBegin', {
      guid: 'late',
      frameId: 'hidden',
      url: 'https://example.test/file.bin',
    })
    await settle()
    await stopping
    expect(browser.canceled).toEqual(['late'])
    expect(browser.listenerCount('downloadWillBegin')).toBe(countBefore - 1)
    browser.fire('downloadWillBegin', {
      guid: 'after-removal',
      frameId: 'hidden',
      url: 'https://example.test/file.bin',
    })
    await settle()
    expect(browser.canceled).toEqual(['late'])
  })

  it('removes its listener at once when stopped by an abort', async () => {
    const browser = fakeSession({
      info: (pageId) =>
        pageId === 7 ? { pageId: 7, tabId: 70, targetId: 'hidden' } : undefined,
    })
    const stop = await watchTabDownloads(browser.session, 7)
    const countBefore = browser.listenerCount('downloadWillBegin')
    const stopping = stop(true)
    expect(browser.listenerCount('downloadWillBegin')).toBe(countBefore - 1)
    browser.fire('downloadWillBegin', {
      guid: 'after-abort',
      frameId: 'hidden',
      url: 'https://example.test/file.bin',
    })
    await settle()
    await stopping
    expect(browser.canceled).toEqual([])
  })

  it('does not list the hidden tab download it canceled, but lists other downloads', async () => {
    const browser = fakeSession({
      info: (pageId) =>
        pageId === 7 ? { pageId: 7, tabId: 70, targetId: 'hidden' } : undefined,
    })
    const stop = await watchTabDownloads(browser.session, 7)
    browser.fire('downloadWillBegin', {
      guid: 'hidden-read',
      frameId: 'hidden',
      url: 'https://private.example/attachment.pdf',
    })
    browser.fire('downloadWillBegin', {
      guid: 'user-tab',
      frameId: 'user-tab',
      url: 'https://example.example/file.bin',
    })
    await settle()
    expect(browser.canceled).toEqual(['hidden-read'])
    expect(
      downloadsOf(browser.session)
        ?.list()
        .map((r) => r.guid),
    ).toEqual(['user-tab'])
    await stop()
  })

  it('keeps two reads apart and removes its listener when stopped', async () => {
    const info = (pageId: number): Page | undefined => {
      if (pageId === 7) return { pageId: 7, tabId: 70, targetId: 'one' }
      if (pageId === 8) return { pageId: 8, tabId: 80, targetId: 'two' }
      return undefined
    }
    const browser = fakeSession({ info })
    const stopOne = await watchTabDownloads(browser.session, 7)
    const stopTwo = await watchTabDownloads(browser.session, 8)
    browser.fire('downloadWillBegin', {
      guid: 'one',
      frameId: 'one',
      url: 'https://example.test/a',
    })
    browser.fire('downloadWillBegin', {
      guid: 'two',
      frameId: 'two',
      url: 'https://example.test/a',
    })
    browser.fire('downloadWillBegin', {
      guid: 'user',
      frameId: 'user-tab',
      url: 'https://example.test/a',
    })
    await settle()
    expect(browser.canceled.sort()).toEqual(['one', 'two'])

    const before = browser.listenerCount('downloadWillBegin')
    await stopOne()
    expect(browser.listenerCount('downloadWillBegin')).toBe(before - 1)
    browser.fire('downloadWillBegin', {
      guid: 'one-after',
      frameId: 'one',
      url: 'https://example.test/a',
    })
    browser.fire('downloadWillBegin', {
      guid: 'two-after',
      frameId: 'two',
      url: 'https://example.test/a',
    })
    await settle()
    expect(browser.canceled.sort()).toEqual(['one', 'two', 'two-after'])
    await stopTwo()
    expect(browser.listenerCount('downloadWillBegin')).toBe(before - 2)
  })
})
