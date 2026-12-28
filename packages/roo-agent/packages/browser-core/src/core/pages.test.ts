import { describe, expect, it } from 'bun:test'
import { PageGoneError } from '../backends/cdp'
import { actingFor, currentActor } from './actor'
import type { CdpConnection } from './connection'
import { PageManager, PageUnresponsiveError } from './pages'

function tab(targetId: string, url: string) {
  return {
    targetId,
    tabId: 42,
    url,
    title: targetId,
    isActive: true,
    isLoading: false,
    loadProgress: 1,
    isPinned: false,
    isHidden: true,
  }
}

describe('PageManager', () => {
  it('announces creation before waiting for the new page to load', async () => {
    let release!: (value: { tab: ReturnType<typeof tab> }) => void
    const loaded = new Promise<{ tab: ReturnType<typeof tab> }>((resolve) => {
      release = resolve
    })
    const created: number[] = []
    const cdp = {
      Browser: {
        createTab: async () => ({ tab: tab('new', 'https://new.example') }),
        getTabInfo: () => loaded,
      },
      connectionEpoch: () => 1,
      isConnected: () => true,
    } as unknown as CdpConnection
    const pages = new PageManager(cdp)
    const creating = pages.newPage('https://new.example', {
      onCreated: (id) => {
        created.push(id)
      },
    })
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(created).toEqual([42])
    release({ tab: tab('new', 'https://new.example') })
    expect(await creating).toBe(1)
  })

  it('keeps one page id when another caller lists the tab while it loads', async () => {
    // Many agents open and list tabs at once: a list() that lands between
    // createTab and the end of newPage's load wait must not leave the same
    // tab registered under two page ids.
    let release!: (value: { tab: ReturnType<typeof tab> }) => void
    const loaded = new Promise<{ tab: ReturnType<typeof tab> }>((resolve) => {
      release = resolve
    })
    const cdp = {
      Browser: {
        createTab: async () => ({ tab: tab('new', 'https://new.example') }),
        getTabInfo: () => loaded,
        getTabs: async () => ({ tabs: [tab('new', 'https://new.example')] }),
      },
      connectionEpoch: () => 1,
      isConnected: () => true,
    } as unknown as CdpConnection
    const pages = new PageManager(cdp)
    const creating = pages.newPage('https://new.example')
    await Promise.resolve()
    const listed = await pages.list()
    expect(listed.map((page) => page.pageId)).toEqual([1])
    release({ tab: tab('new', 'https://new.example') })
    expect(await creating).toBe(1)
    expect((await pages.list()).map((page) => page.pageId)).toEqual([1])
    expect(pages.getInfoByTarget('new')?.pageId).toBe(1)
  })

  it('refuses an address without a full URL scheme instead of opening a blank page', async () => {
    let created = 0
    const cdp = {
      Browser: {
        createTab: async () => {
          created += 1
          return { tab: tab('new', '') }
        },
        getTabInfo: async () => ({ tab: tab('new', '') }),
      },
      connectionEpoch: () => 1,
      isConnected: () => true,
    } as unknown as CdpConnection
    const pages = new PageManager(cdp)

    for (const url of [
      'example.com',
      'www.example.test/x',
      'google.com/search?q=1',
      'not a url',
      'localhost:60685/plain',
    ]) {
      await expect(pages.newPage(url)).rejects.toThrow(/full|scheme|address/)
    }
    expect(created).toBe(0)
    await expect(pages.newPage('about:blank')).resolves.toBe(1)
  })

  it('does not register a tab that closed while it was loading', async () => {
    let polls = 0
    const cdp = {
      Browser: {
        createTab: async () => ({ tab: tab('new', 'https://new.example') }),
        getTabInfo: async () => {
          polls += 1
          if (polls === 1) {
            return {
              tab: {
                ...tab('new', 'https://new.example'),
                isLoading: true,
                loadProgress: 0.5,
              },
            }
          }
          throw new Error('CDP error: No tab with given id')
        },
      },
      connectionEpoch: () => 1,
      isConnected: () => true,
    } as unknown as CdpConnection
    const pages = new PageManager(cdp)

    await expect(pages.newPage('https://new.example')).rejects.toThrow(
      'not found after creation',
    )
    expect(pages.getInfoByTarget('new')).toBeUndefined()
  })

  it('opens new pages in the background unless asked otherwise', async () => {
    const params: unknown[] = []
    const cdp = {
      Browser: {
        createTab: async (p: unknown) => {
          params.push(p)
          return { tab: tab('new', 'https://new.example') }
        },
        getTabInfo: async () => ({ tab: tab('new', 'https://new.example') }),
      },
      connectionEpoch: () => 1,
      isConnected: () => true,
    } as unknown as CdpConnection
    const pages = new PageManager(cdp)
    await pages.newPage('https://new.example')
    await pages.newPage('https://new.example', { background: false })
    expect(params).toEqual([
      { url: 'https://new.example', background: true },
      { url: 'https://new.example', background: false },
    ])
  })

  describe('when the window a chat works in is closed', () => {
    const regular = { browserContextId: 'Work', browserProfileId: 'Work' }
    const privately = { browserContextId: 'Work' }
    const otherProfile = { browserContextId: 'Home', browserProfileId: 'Home' }

    function browserWith(
      windows: Array<{ windowId: number; windowType?: string }>,
    ) {
      const open = new Map(
        windows.map((window) => [
          window.windowId,
          { windowType: 'normal', ...window },
        ]),
      )
      let nextTab = 100
      const newTab = (windowId: number) => ({
        ...tab(`target-${nextTab}`, 'https://a.example'),
        ...open.get(windowId),
        tabId: nextTab++,
      })
      const tabs = windows.map((window) => newTab(window.windowId))
      const cdp = {
        Browser: {
          getTabs: async () => ({ tabs }),
          getWindows: async () => ({ windows: [...open.values()] }),
          createTab: async ({ windowId }: { windowId: number }) => {
            if (!open.has(windowId)) {
              throw new Error('CDP error: Browser window not found')
            }
            const created = newTab(windowId)
            tabs.push(created)
            return { tab: created }
          },
          getTabInfo: async ({ tabId }: { tabId: number }) => ({
            tab: tabs.find((entry) => entry.tabId === tabId),
          }),
        },
        connectionEpoch: () => 1,
        isConnected: () => true,
      } as unknown as CdpConnection
      return { pages: new PageManager(cdp), open }
    }

    it.each([
      ['regular', regular, 4],
      ['private', privately, 3],
    ])('opens tabs in another %s window', async (_kind, owner, expected) => {
      const { pages, open } = browserWith([
        { windowId: 1, ...owner },
        { windowId: 2, ...otherProfile },
        { windowId: 5, windowType: 'popup', ...owner },
        { windowId: 3, ...privately },
        { windowId: 4, ...regular },
      ])
      await pages.list()
      open.delete(1)
      const page = await pages.newPage('https://a.example', { windowId: 1 })
      expect(pages.getInfo(page)?.windowId).toBe(expected)
    })

    it('never moves a private chat into a normal window', async () => {
      const { pages, open } = browserWith([
        { windowId: 1, ...privately },
        { windowId: 2, ...regular },
      ])
      await pages.list()
      open.delete(1)
      await expect(
        pages.newPage('https://a.example', { windowId: 1 }),
      ).rejects.toThrow('window this chat was using is closed')
    })
  })

  it('opens a page without a window in a normal window, not a private one', async () => {
    const params: unknown[] = []
    const cdp = {
      Browser: {
        getWindows: async () => ({
          windows: [
            {
              windowId: 2,
              windowType: 'normal',
              browserContextId: 'Default',
              isVisible: true,
              isActive: true,
            },
            {
              windowId: 1,
              windowType: 'normal',
              browserContextId: 'Default',
              browserProfileId: 'Default',
              isVisible: true,
              isActive: false,
            },
          ],
        }),
        createTab: async (request: unknown) => {
          params.push(request)
          return { tab: tab('new', 'https://new.example') }
        },
        getTabInfo: async () => ({ tab: tab('new', 'https://new.example') }),
      },
      connectionEpoch: () => 1,
      isConnected: () => true,
    } as unknown as CdpConnection
    const pages = new PageManager(cdp)

    await pages.newPage('https://new.example')

    expect(params).toEqual([
      {
        url: 'https://new.example',
        background: true,
        windowId: 1,
      },
    ])
  })

  it('projects protocol tabs into the owned page model', async () => {
    const getTabsCalls: unknown[][] = []
    const cdp = {
      Browser: {
        getTabs: async (...args: unknown[]) => {
          getTabsCalls.push(args)
          return { tabs: [tab('target-a', 'https://a.example')] }
        },
      },
      connectionEpoch: () => 1,
      isConnected: () => true,
    } as unknown as CdpConnection
    const pages = new PageManager(cdp)

    const listed = await pages.list()

    expect(getTabsCalls).toEqual([[]])
    expect(listed).toEqual([
      {
        pageId: 1,
        targetId: 'target-a',
        tabId: 42,
        url: 'https://a.example',
        title: 'target-a',
        isActive: true,
        isLoading: false,
        loadProgress: 1,
        isPinned: false,
      },
    ])
    expect(listed[0]).not.toHaveProperty('isHidden')
  })

  it('marks tabs of a private window, not a regular one', async () => {
    const cdp = {
      Browser: {
        getTabs: async () => ({
          tabs: [
            {
              ...tab('target-a', 'https://a.example'),
              tabId: 43,
              browserContextId: 'Default',
              browserProfileId: 'Default',
            },
            {
              ...tab('target-b', 'https://b.example'),
              tabId: 44,
              browserContextId: 'Default',
            },
          ],
        }),
      },
      connectionEpoch: () => 1,
      isConnected: () => true,
    } as unknown as CdpConnection
    const pages = new PageManager(cdp)

    const listed = await pages.list()
    expect(listed.map((page) => [page.url, page.isPrivate])).toEqual([
      ['https://a.example', undefined],
      ['https://b.example', true],
    ])
  })

  it('keeps a page id across an internal browser page', async () => {
    let extensionUrl = 'chrome-extension://abc/page.html'
    const cdp = {
      Browser: {
        getTabs: async () => ({
          tabs: [
            tab('target-a', 'https://a.example'),
            { ...tab('target-ext', ''), tabId: 43, url: extensionUrl },
          ],
        }),
      },
      connectionEpoch: () => 1,
      isConnected: () => true,
    } as unknown as CdpConnection
    const pages = new PageManager(cdp)
    expect((await pages.list()).map((page) => page.url)).toEqual([
      'https://a.example',
    ])
    const all = await pages.list({ includeHidden: true })
    expect(all.map((page) => [page.pageId, page.url])).toEqual([
      [1, 'https://a.example'],
      [2, 'chrome-extension://abc/page.html'],
    ])
    expect(all[1]?.hidden).toBe(true)

    extensionUrl = 'https://b.example'
    expect((await pages.list()).map((page) => [page.pageId, page.url])).toEqual(
      [
        [1, 'https://a.example'],
        [2, 'https://b.example'],
      ],
    )
    expect(pages.getInfo(2)?.hidden).toBeUndefined()
  })

  it('gives an internal browser page no page id for its tab', async () => {
    let url = 'chrome-extension://roo/app.html#/settings'
    const cdp = {
      Browser: {
        getTabs: async () => ({
          tabs: [
            tab('target-a', 'https://a.example'),
            { ...tab('target-ext', ''), tabId: 43, url },
          ],
        }),
      },
      connectionEpoch: () => 1,
      isConnected: () => true,
    } as unknown as CdpConnection
    const pages = new PageManager(cdp)
    const known = tab('target-a', '').tabId
    expect([...(await pages.resolveTabIds([known, 43]))]).toEqual([[known, 1]])
    // Its id is kept, and counts again once the tab shows a normal page.
    expect(pages.getInfo(2)?.hidden).toBe(true)
    url = 'https://b.example'
    expect([...(await pages.resolveTabIds([known, 43]))]).toEqual([
      [known, 1],
      [43, 2],
    ])
  })

  it('does not overwrite a newer page rebind with a stale response', async () => {
    let tabs = [tab('target-a', 'https://a.example')]
    let releaseRefresh: (value: { tab: ReturnType<typeof tab> }) => void = () =>
      undefined
    let markRefreshStarted: () => void = () => undefined
    const refreshStarted = new Promise<void>((resolve) => {
      markRefreshStarted = resolve
    })
    const staleRefresh = new Promise<{ tab: ReturnType<typeof tab> }>(
      (resolve) => {
        releaseRefresh = resolve
      },
    )
    const cdp = {
      Browser: {
        getTabs: async () => ({ tabs }),
        getTabInfo: async () => {
          markRefreshStarted()
          return staleRefresh
        },
      },
      connectionEpoch: () => 1,
      isConnected: () => true,
    } as unknown as CdpConnection
    const pages = new PageManager(cdp)
    await pages.list()

    const refresh = pages.refresh(1)
    await refreshStarted
    tabs = [tab('target-b', 'https://b.example')]
    await pages.list()
    releaseRefresh({ tab: tab('target-a', 'https://a.example') })

    expect(await refresh).toMatchObject({
      targetId: 'target-b',
      url: 'https://b.example',
    })
    expect(pages.getInfo(1)).toMatchObject({
      targetId: 'target-b',
      url: 'https://b.example',
    })
  })

  it('focus selects the tab and raises its window for the user', async () => {
    const calls: string[] = []
    const shown = { ...tab('target-a', 'https://a.example'), windowId: 7 }
    const cdp = {
      Browser: {
        getTabs: async () => ({ tabs: [shown] }),
        getTabInfo: async () => ({ tab: shown }),
        activateTab: async (params: { tabId: number }) => {
          calls.push(`tab:${params.tabId}`)
        },
        activateWindow: async (params: { windowId: number }) => {
          calls.push(`window:${params.windowId}`)
        },
      },
      connectionEpoch: () => 1,
      isConnected: () => true,
    } as unknown as CdpConnection
    const pages = new PageManager(cdp)
    const [page] = await pages.list()
    const focused = await pages.activate(page.pageId)
    expect(calls).toEqual(['tab:42', 'window:7'])
    expect(focused.url).toBe('https://a.example')
  })

  describe('attach on a page a JavaScript dialog blocks', () => {
    /**
     * Fake browser where Target.attachToTarget answers (browser side) but the
     * domain enables wait on the renderer until `unblock()`, as they do while
     * a JavaScript dialog is open.
     */
    function blockedBrowser() {
      const events: string[] = []
      let unblock = () => {}
      const renderer = new Promise<void>((resolve) => {
        unblock = resolve
      })
      const enable = (domain: string) => async () => {
        events.push(`${domain}.enable`)
        await renderer
        return {}
      }
      const cdp = {
        Browser: {
          getTabs: async () => ({
            tabs: [tab('target-a', 'https://a.example')],
          }),
        },
        Target: {
          attachToTarget: async () => {
            events.push('attach')
            return { sessionId: 'S1' }
          },
        },
        session: () => ({
          Page: { enable: enable('Page') },
          DOM: { enable: enable('DOM') },
          Runtime: { enable: enable('Runtime') },
          Accessibility: { enable: enable('Accessibility') },
        }),
        connectionEpoch: () => 1,
        isConnected: () => true,
      } as unknown as CdpConnection
      return { cdp, events, unblock: () => unblock() }
    }

    it('returns as soon as the dialog is reported, bound before enabling', async () => {
      const browser = blockedBrowser()
      let notifyDialog = () => {}
      const pages = new PageManager(browser.cdp, {
        onSessionCreated: (_session, pageId, sessionId) => {
          browser.events.push(`bind ${pageId}:${sessionId}`)
        },
        onSessionAttached: async () => {
          browser.events.push('attached')
        },
        watchDialog: (_pageId, listener) => {
          notifyDialog = listener
          return () => {}
        },
      })
      await pages.list()

      const started = Date.now()
      const attaching = pages.getSession(1)
      // Page.enable makes the browser report the dialog to the bound session.
      await Promise.resolve()
      await new Promise((resolve) => setTimeout(resolve, 10))
      notifyDialog()
      const attached = await attaching
      expect(attached.sessionId).toBe('S1')
      expect(Date.now() - started).toBeLessThan(1_000)
      expect(browser.events.slice(0, 3)).toEqual([
        'attach',
        'bind 1:S1',
        'Page.enable',
      ])
      expect(browser.events).not.toContain('attached')

      // Once the dialog is answered the background enables finish the attach,
      // and later calls reuse the same session without attaching again.
      browser.unblock()
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(browser.events).toContain('attached')
      expect((await pages.getSession(1)).sessionId).toBe('S1')
      expect(browser.events.filter((e) => e === 'attach')).toHaveLength(1)
    })

    it('reports a page frozen by an unseen dialog instead of hanging', async () => {
      const browser = blockedBrowser()
      const pages = new PageManager(browser.cdp)
      await pages.list()

      const started = Date.now()
      const error = await pages.getSession(1).catch((e: unknown) => e)
      const elapsed = Date.now() - started
      expect(error).toBeInstanceOf(PageUnresponsiveError)
      expect(String((error as Error).message)).toContain(
        'navigate action="reload"',
      )
      // The responsiveness probe, far below the 60 s CDP request timeout.
      expect(elapsed).toBeLessThan(10_000)

      // Browser-side commands (reload/navigate) can still get the session;
      // the in-flight attach is reused, not repeated.
      const forReload = await pages.getSession(1, { allowUnresponsive: true })
      expect(forReload.sessionId).toBe('S1')
      expect(browser.events.filter((e) => e === 'attach')).toHaveLength(1)
      browser.unblock()
    }, 30_000)

    it('does not ask the user to answer a stuck dialog in Full access', () => {
      const error = new PageUnresponsiveError(3, 'https://stuck.test/')
      expect(error.messageFor(false)).toBe(error.message)
      expect(error.message).toContain('Ask the user to answer it in the tab')
      expect(error.messageFor(true)).not.toMatch(/ask the user/i)
      expect(error.messageFor(true)).toContain('navigate action="reload"')
      // A loading page waits on its server; asking is not part of that text.
      const loading = new PageUnresponsiveError(4, 'https://slow.test/', true)
      expect(loading.messageFor(true)).toBe(loading.message)
    })

    it('says a page still loading waits on its server, not on a dialog', async () => {
      const browser = blockedBrowser()
      Object.assign(browser.cdp.Browser, {
        getTabInfo: async () => ({
          tab: { ...tab('target-a', 'https://slow.example/'), isLoading: true },
        }),
      })
      const pages = new PageManager(browser.cdp)
      await pages.list()
      const error = await pages.getSession(1).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(PageUnresponsiveError)
      expect((error as PageUnresponsiveError).loading).toBe(true)
      expect(String((error as Error).message)).toContain(
        'https://slow.example/',
      )
      expect(String((error as Error).message)).toContain('still loading')
      expect(String((error as Error).message)).not.toContain('alert')
      browser.unblock()
    }, 30_000)
  })

  describe('attach on a crashed tab', () => {
    function crashedBrowser() {
      const events: string[] = []
      const state = { crashed: true }
      const enable = (domain: string) => async () => {
        events.push(`${domain}.enable`)
        if (state.crashed)
          throw new PageGoneError('crashed', `${domain}.enable`)
        return {}
      }
      let attaches = 0
      const cdp = {
        Browser: {
          getTabs: async () => ({
            tabs: [tab('target-a', 'https://a.example')],
          }),
        },
        Target: {
          attachToTarget: async () => {
            attaches++
            events.push('attach')
            return { sessionId: `S${attaches}` }
          },
        },
        session: () => ({
          Page: { enable: enable('Page') },
          DOM: { enable: enable('DOM') },
          Runtime: { enable: enable('Runtime') },
          Accessibility: { enable: enable('Accessibility') },
        }),
        connectionEpoch: () => 1,
        isConnected: () => true,
      } as unknown as CdpConnection
      return { cdp, events, state }
    }

    it('fails fast while crashed, then reattaches the same session once the tab is reloaded', async () => {
      const browser = crashedBrowser()
      const created: string[] = []
      const attached: string[] = []
      const pages = new PageManager(browser.cdp, {
        onSessionCreated: (_session, _pageId, sessionId) => {
          created.push(sessionId)
        },
        onSessionAttached: async (_session, _pageId, sessionId) => {
          attached.push(sessionId)
        },
      })
      await pages.list()

      const error = await pages.getSession(1).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(PageGoneError)
      // Reload needs only the session; it reuses the crashed tab's one.
      const forReload = await pages.getSession(1, { allowUnresponsive: true })
      expect(forReload.sessionId).toBe('S1')
      await Bun.sleep(0)

      browser.state.crashed = false
      const revived = await pages.getSession(1)
      expect(revived.sessionId).toBe('S1')
      expect(attached).toEqual(['S1'])
      // One debugger session for the tab, not one per call while it was down.
      expect(browser.events.filter((e) => e === 'attach')).toHaveLength(1)
      expect(created).toEqual(['S1'])
      // Later calls reuse the enabled session.
      expect((await pages.getSession(1)).sessionId).toBe('S1')
      expect(browser.events.filter((e) => e === 'Page.enable')).toHaveLength(3)
    })
  })

  describe('a tab the browser put to sleep', () => {
    /** Such a tab has a history but no renderer until it is loaded again. */
    function sleepingBrowser(width = 0) {
      const calls: string[] = []
      const state = { asleep: true, width, tabId: 42, targetId: 'target-a' }
      const listeners = new Map<string, (p: unknown, s: string) => void>()
      const enable = (domain: string) => async () => {
        if (state.asleep) throw new PageGoneError('crashed', `${domain}.enable`)
        return {}
      }
      const cdp = {
        Browser: {
          getTabs: async () => ({
            tabs: [
              {
                ...tab(state.targetId, 'https://a.example'),
                tabId: state.tabId,
                isActive: false,
              },
            ],
          }),
          getWindowForTarget: async () => ({
            windowId: 7,
            bounds: { width: 1200, height: 900 },
          }),
          activateTab: async () => {
            calls.push('activate')
          },
        },
        Target: {
          attachToTarget: async ({ targetId }: { targetId: string }) => ({
            sessionId: `session of ${targetId}`,
          }),
        },
        session: () => ({
          Page: {
            enable: enable('Page'),
            getNavigationHistory: async () => ({
              currentIndex: 1,
              entries: [{ id: 5 }, { id: 9 }],
            }),
            navigateToHistoryEntry: async (p: { entryId: number }) => {
              calls.push(`load entry ${p.entryId}`)
              // As an agent's own step it would wait for a watch on the page,
              // which itself waits for the page to wake.
              expect(currentActor()).toBeUndefined()
              state.asleep = false
            },
            getLayoutMetrics: async () => ({
              cssLayoutViewport: { clientWidth: state.width },
            }),
          },
          DOM: { enable: enable('DOM') },
          Runtime: {
            enable: enable('Runtime'),
            evaluate: async () => ({
              result: { value: { readyState: 'complete', url: '' } },
            }),
          },
          Accessibility: { enable: enable('Accessibility') },
          Emulation: {
            setDeviceMetricsOverride: async (p: {
              width: number
              height: number
            }) => {
              if (state.asleep) throw new Error('this ends the browser')
              calls.push(`size ${p.width}`)
              state.width = p.width
            },
            clearDeviceMetricsOverride: async () => {
              calls.push('no emulation')
            },
          },
        }),
        onSessionEvent: (event: string, listener: () => void) => {
          listeners.set(event, listener)
          return () => listeners.delete(event)
        },
        connectionEpoch: () => 1,
        isConnected: () => true,
      } as unknown as CdpConnection
      return { cdp, calls, state, listeners }
    }

    it('loads its current page once, in the background, for all callers', async () => {
      const { cdp, calls } = sleepingBrowser(800)
      const pages = new PageManager(cdp)
      await pages.list()
      const got = await actingFor({ id: 'agent', acting: true }, () =>
        Promise.all([pages.getSession(1), pages.getSession(1)]),
      )
      expect(got.map((page) => page.sessionId)).toEqual([
        'session of target-a',
        'session of target-a',
      ])
      expect(calls).toEqual(['load entry 9'])
    })

    it('stays asleep for a caller that does not need its content', async () => {
      const { cdp, calls } = sleepingBrowser()
      const pages = new PageManager(cdp)
      await pages.list()
      await pages.getSession(1, { allowUnresponsive: true })
      await expect(pages.getSession(1, { wake: false })).rejects.toThrow()
      expect(calls).toEqual([])
    })

    it('gets the size of its window after each load, without emulation', async () => {
      const { cdp, calls, state, listeners } = sleepingBrowser()
      const pages = new PageManager(cdp)
      await pages.list()
      const { sessionId } = await pages.getSession(1)
      expect(calls).toEqual(['load entry 9', 'size 1200', 'no emulation'])

      const navigated = listeners.get('Page.frameNavigated')
      state.width = 0
      navigated?.({ frame: { id: 'child', parentId: 'top' } }, sessionId)
      navigated?.({ frame: { id: 'top' } }, 'another page')
      await Bun.sleep(5)
      expect(calls).toHaveLength(3)
      navigated?.({ frame: { id: 'top' } }, sessionId)
      await Bun.sleep(5)
      expect(calls.slice(3)).toEqual(['size 1200', 'no emulation'])

      pages.detachSession(sessionId)
      expect(listeners.size).toBe(0)
    })

    it('keeps its page id when the browser gives it a new tab id', async () => {
      const { cdp, state } = sleepingBrowser(800)
      const gone: number[] = []
      const pages = new PageManager(cdp, {
        onPageDetached: (pageId) => gone.push(pageId),
      })
      await pages.list()
      state.tabId = 43
      state.targetId = 'target-b'
      pages.replaceTab(42, 43)
      expect(pages.getTabId(1)).toBe(43)
      expect((await pages.getSession(1)).targetId).toBe('target-b')
      expect((await pages.list()).map((page) => page.pageId)).toEqual([1])
      expect(gone).toEqual([1])
    })

    it('leaves the page ids alone when the new tab was listed first', async () => {
      const { cdp, state } = sleepingBrowser(800)
      const pages = new PageManager(cdp)
      await pages.list()
      state.tabId = 43
      state.targetId = 'target-b'
      await pages.list()
      pages.replaceTab(42, 43)
      expect((await pages.list()).map((page) => page.pageId)).toEqual([2])
    })
  })
})
