import { describe, expect, it } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import type { CdpConnection } from './connection'
import { FrameRegistry } from './observer/frames'
import type { PageManager } from './pages'
import { BrowserSession } from './session'

describe('BrowserSession target-bound screenshots', () => {
  it('discards pixels when the page id is rebound during capture', async () => {
    let targetId = 'target-a'
    const pageSession = {
      Page: {
        captureScreenshot: async () => {
          targetId = 'target-b'
          return { data: '/9g=' }
        },
      },
    } as unknown as ProtocolApi
    const pages = {
      getInfo: () => ({ pageId: 7, targetId }),
      getSession: async () => ({
        session: pageSession,
        sessionId: 'cdp-session',
        targetId: 'target-a',
        url: 'https://example.com',
      }),
      refresh: async () => ({ pageId: 7, targetId }),
    } as unknown as PageManager
    const browser = Object.create(BrowserSession.prototype) as BrowserSession
    Object.defineProperties(browser, {
      pages: { value: pages },
      observers: { value: new Map() },
      frames: { value: {} },
    })

    expect(
      await browser.screenshotForTarget(7, 'target-a', {
        format: 'jpeg',
        annotate: false,
      }),
    ).toBeNull()
  })
})

describe('BrowserSession.pageOfFrame', () => {
  type Attached = (params: unknown) => void

  /** A page with a same-site frame, and a cross-site frame with one inside. */
  async function browserWithFrames(answers = true) {
    const listeners: Attached[] = []
    const targets: Record<string, object> = {
      page: { targetId: 'page', type: 'page', tabId: 7 },
      cross: { targetId: 'cross', type: 'iframe', parentId: 'page', tabId: 7 },
    }
    const trees: Record<string, object> = {
      'page-session': {
        frame: { id: 'page' },
        childFrames: [{ frame: { id: 'same-site' } }],
      },
      'cross-session': {
        frame: { id: 'cross' },
        childFrames: [{ frame: { id: 'nested' } }],
      },
    }
    const connection = {
      Target: {
        on: (event: string, listener: Attached) => {
          if (event === 'attachedToTarget') listeners.push(listener)
        },
        getTargetInfo: async ({ targetId }: { targetId: string }) => {
          if (!targets[targetId]) throw new Error('No target with given id')
          return { targetInfo: targets[targetId] }
        },
      },
      session: (id: string) => ({
        Page: {
          getFrameTree: () =>
            answers
              ? Promise.resolve({ frameTree: trees[id] })
              : new Promise(() => {}),
        },
        DOM: { enable: async () => {} },
        Accessibility: { enable: async () => {} },
        Target: { setAutoAttach: async () => {} },
      }),
    } as unknown as CdpConnection
    const browser = Object.create(BrowserSession.prototype) as BrowserSession
    const frames = new FrameRegistry(connection)
    Object.defineProperties(browser, {
      connection: { value: connection },
      frames: { value: frames },
    })
    await frames.registerPage(connection.session('x'), 1, 'page-session')
    for (const listener of listeners) {
      listener({
        sessionId: 'cross-session',
        targetInfo: { targetId: 'cross', type: 'iframe' },
      })
    }
    return browser
  }

  it('finds the page of any frame in it', async () => {
    const browser = await browserWithFrames()
    for (const frame of ['page', 'same-site', 'cross', 'nested']) {
      expect(await browser.pageOfFrame(frame)).toEqual({
        targetId: 'page',
        tabId: 7,
      })
    }
    expect(await browser.pageOfFrame('gone')).toBeUndefined()
  })

  it('gives up on a page that does not answer', async () => {
    const browser = await browserWithFrames(false)
    expect(await browser.pageOfFrame('same-site')).toBeUndefined()
  })
})

describe('BrowserSession detached pages', () => {
  it('forgets an observer and frame sessions when a page is gone', async () => {
    let tabs = [
      {
        targetId: 'page-1',
        tabId: 7,
        windowId: 1,
        title: '',
        url: 'https://example.com',
        isActive: true,
        isLoading: false,
        loadProgress: 1,
        isPinned: false,
      },
    ]
    const connection = {
      Browser: {
        on: () => () => {},
        getTabs: async () => ({ tabs }),
      },
      Target: { on: () => () => {} },
      isConnected: () => true,
      connectionEpoch: () => 0,
      session: () => ({ Target: { setAutoAttach: async () => {} } }),
    } as unknown as CdpConnection
    const browser = new BrowserSession(connection)
    expect((await browser.pages.list()).map((page) => page.pageId)).toEqual([1])
    const frames = (browser as unknown as { frames: FrameRegistry }).frames
    await frames.registerPage(
      connection.session('page-session'),
      1,
      'page-session',
    )
    const observer = browser.observe(1)
    expect(browser.pageSessions(1)).toHaveLength(1)

    tabs = []
    expect(await browser.pages.list()).toEqual([])
    expect(browser.pageSessions(1)).toEqual([])
    expect(browser.observe(1)).not.toBe(observer)
  })
})
