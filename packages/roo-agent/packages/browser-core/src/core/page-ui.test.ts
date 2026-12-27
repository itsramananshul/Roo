import { describe, expect, it, setSystemTime } from 'bun:test'
import type { CdpConnection } from './connection'
import { PageUiTracker } from './page-ui'

type Handler = (params: unknown, sessionId?: string) => void

/** Minimal CDP connection: session-tagged and root events, recorded commands. */
function fakeConnection() {
  const sessionHandlers = new Map<string, Handler[]>()
  const rootHandlers = new Map<string, Handler[]>()
  const calls: Array<{ method: string; params: unknown }> = []
  let epoch = 0
  const add = (map: Map<string, Handler[]>, event: string, h: Handler) => {
    map.set(event, [...(map.get(event) ?? []), h])
    return () => {
      map.set(
        event,
        (map.get(event) ?? []).filter((x) => x !== h),
      )
    }
  }
  const connection = {
    session: (sessionId: string) => ({
      Page: {
        setInterceptFileChooserDialog: async (params: unknown) => {
          calls.push({
            method: `Page.setInterceptFileChooserDialog ${sessionId}`,
            params,
          })
        },
      },
    }),
    connectionEpoch: () => epoch,
    onSessionEvent: (event: string, h: Handler) =>
      add(sessionHandlers, event, h),
    Target: {
      on: (event: string, h: Handler) =>
        add(rootHandlers, `Target.${event}`, h),
      setDiscoverTargets: async (params: unknown) => {
        calls.push({ method: 'Target.setDiscoverTargets', params })
      },
    },
  }
  return {
    connection: connection as unknown as CdpConnection,
    calls,
    bumpEpoch: () => {
      epoch++
    },
    emitSession(event: string, params: unknown, sessionId: string) {
      for (const h of sessionHandlers.get(event) ?? []) h(params, sessionId)
    },
    emitRoot(event: string, params: unknown) {
      for (const h of rootHandlers.get(event) ?? []) h(params)
    },
  }
}

const confirm = {
  url: 'https://shop.test/cart',
  frameId: 'F1',
  message: 'Remove item?',
  type: 'confirm',
  hasBrowserHandler: true,
}

describe('PageUiTracker', () => {
  it('tracks dialogs per page by session and clears them on close', () => {
    const cdp = fakeConnection()
    const tracker = new PageUiTracker(cdp.connection)
    tracker.bindPage(1, 'S1', 'T1')
    tracker.bindPage(2, 'S2', 'T2')
    const seen: number[] = []
    tracker.onDialog(2, (d) => seen.push(d.pageId))

    cdp.emitSession('Page.javascriptDialogOpening', confirm, 'S1')
    expect(tracker.pendingDialog(1)).toMatchObject({
      pageId: 1,
      type: 'confirm',
      message: 'Remove item?',
    })
    expect(tracker.pendingDialog(2)).toBeUndefined()
    expect(seen).toEqual([])

    cdp.emitSession('Page.javascriptDialogOpening', confirm, 'S2')
    expect(seen).toEqual([2])
    cdp.emitSession(
      'Page.javascriptDialogClosed',
      { frameId: 'F1', result: true, userInput: '' },
      'S1',
    )
    expect(tracker.pendingDialog(1)).toBeUndefined()
    expect(tracker.pendingDialogs().map((d) => d.pageId)).toEqual([2])
  })

  it('ignores events from sessions it was never told about', () => {
    const cdp = fakeConnection()
    const tracker = new PageUiTracker(cdp.connection)
    cdp.emitSession('Page.javascriptDialogOpening', confirm, 'OOPIF')
    expect(tracker.pendingDialogs()).toEqual([])
  })

  it('drops session state on reconnect, detach and page close', () => {
    const cdp = fakeConnection()
    const tracker = new PageUiTracker(cdp.connection)
    tracker.bindPage(1, 'S1')
    cdp.emitSession('Page.javascriptDialogOpening', confirm, 'S1')
    cdp.bumpEpoch()
    expect(tracker.pendingDialog(1)).toBeUndefined()

    tracker.bindPage(1, 'S1b')
    cdp.emitSession('Page.javascriptDialogOpening', confirm, 'S1b')
    cdp.emitRoot('Target.detachedFromTarget', { sessionId: 'S1b' })
    expect(tracker.pendingDialog(1)).toBeUndefined()

    tracker.bindPage(3, 'S3')
    cdp.emitSession(
      'Page.fileChooserOpened',
      { frameId: 'F', mode: 'selectSingle', backendNodeId: 9 },
      'S3',
    )
    expect(tracker.pendingFileChooser(3)?.backendNodeId).toBe(9)
    tracker.forgetPage(3)
    expect(tracker.pendingFileChooser(3)).toBeUndefined()
  })

  it('drops a waiting file chooser when the page navigates', () => {
    const cdp = fakeConnection()
    const tracker = new PageUiTracker(cdp.connection)
    tracker.bindPage(3, 'S3', 'T3')
    const chooser = {
      frameId: 'T3',
      mode: 'selectSingle',
      backendNodeId: 9,
    }
    cdp.emitSession('Page.fileChooserOpened', chooser, 'S3')
    expect(tracker.pendingFileChooser(3)).toBeDefined()
    cdp.emitSession(
      'Page.frameStartedNavigating',
      {
        frameId: 'T3',
        url: 'https://other.test/',
        navigationType: 'sameDocument',
      },
      'S3',
    )
    expect(tracker.pendingFileChooser(3)).toBeDefined()
    cdp.emitSession(
      'Page.frameStartedNavigating',
      {
        frameId: 'T3',
        url: 'https://other.test/',
        navigationType: 'differentDocument',
      },
      'S3',
    )
    expect(tracker.pendingFileChooser(3)).toBeUndefined()
    cdp.emitSession('Page.fileChooserOpened', chooser, 'S3')
    cdp.emitSession('Page.frameNavigated', { frame: { id: 'T3' } }, 'S3')
    expect(tracker.pendingFileChooser(3)).toBeUndefined()
  })

  it('arms a cross-site frame that attaches while the page is armed', () => {
    const cdp = fakeConnection()
    const tracker = new PageUiTracker(cdp.connection)
    tracker.bindPage(3, 'S3', 'T3')
    cdp.emitSession(
      'Target.attachedToTarget',
      { sessionId: 'F9', targetInfo: { type: 'iframe', targetId: 'frame-9' } },
      'S3',
    )
    expect(cdp.calls).toEqual([])
    tracker.setChooserArmed(3, true)
    cdp.emitSession(
      'Target.attachedToTarget',
      {
        sessionId: 'F10',
        targetInfo: { type: 'iframe', targetId: 'frame-10' },
      },
      'S3',
    )
    expect(cdp.calls).toEqual([
      {
        method: 'Page.setInterceptFileChooserDialog F10',
        params: { enabled: true },
      },
    ])
    cdp.emitSession(
      'Page.fileChooserOpened',
      { frameId: 'child', mode: 'selectSingle', backendNodeId: 5 },
      'F10',
    )
    expect(tracker.pendingFileChooser(3)?.frameSession).toBe('F10')
  })

  it('pairs window.open with the created target and keeps a cursor', () => {
    const cdp = fakeConnection()
    const tracker = new PageUiTracker(cdp.connection)
    tracker.bindPage(1, 'S1', 'T1')
    const cursor = tracker.popupCursor()

    cdp.emitSession(
      'Page.windowOpen',
      {
        url: 'https://pay.test/checkout',
        windowName: '',
        windowFeatures: [],
        userGesture: true,
      },
      'S1',
    )
    cdp.emitRoot('Target.targetCreated', {
      targetInfo: {
        targetId: 'T9',
        type: 'page',
        url: 'about:blank',
        openerId: 'T1',
      },
    })
    // An unrelated tab without an opener is not a popup.
    cdp.emitRoot('Target.targetCreated', {
      targetInfo: { targetId: 'T10', type: 'page', url: 'https://x.test/' },
    })

    const popups = tracker.popupsSince(cursor)
    expect(popups).toHaveLength(1)
    expect(popups[0]).toMatchObject({
      openerPageId: 1,
      targetId: 'T9',
      url: 'https://pay.test/checkout',
      userGesture: true,
    })
    expect(tracker.popupsSince(tracker.popupCursor())).toEqual([])
  })

  it('does not take a tab opened later for a popup that was blocked', () => {
    const cdp = fakeConnection()
    const tracker = new PageUiTracker(cdp.connection)
    tracker.bindPage(1, 'S1', 'T1')
    const url = 'https://ads.test/'
    cdp.emitSession(
      'Page.windowOpen',
      { url, windowName: '', windowFeatures: [], userGesture: true },
      'S1',
    )
    setSystemTime(Date.now() + 60_000)
    cdp.emitRoot('Target.targetCreated', {
      targetInfo: { targetId: 'T9', type: 'page', url },
    })
    setSystemTime()
    expect(tracker.recentPopups()).toHaveLength(1)
    expect(tracker.recentPopups()[0]?.targetId).toBeUndefined()
  })

  it('records opener-only popups (noopener links still carry openerId)', () => {
    const cdp = fakeConnection()
    const tracker = new PageUiTracker(cdp.connection)
    tracker.bindPage(4, 'S4', 'T4')
    cdp.emitRoot('Target.targetCreated', {
      targetInfo: {
        targetId: 'T5',
        type: 'page',
        url: 'https://docs.test/',
        openerId: 'T4',
      },
    })
    expect(tracker.recentPopups()[0]).toMatchObject({
      openerPageId: 4,
      targetId: 'T5',
    })
  })

  it('pairs a middle-click tab that has no opener event', () => {
    const cdp = fakeConnection()
    const tracker = new PageUiTracker(cdp.connection)
    tracker.bindPage(1, 'S1', 'T1')
    const cursor = tracker.popupCursor()
    tracker.noteMiddleClick(1)
    cdp.emitRoot('Target.targetCreated', {
      targetInfo: {
        targetId: 'T11',
        type: 'page',
        url: 'https://docs.test/mid',
      },
    })
    expect(tracker.popupsSince(cursor)).toMatchObject([
      {
        openerPageId: 1,
        openerTargetId: 'T1',
        targetId: 'T11',
        url: 'https://docs.test/mid',
        middleClick: true,
      },
    ])
  })

  it('enables target discovery once per connection epoch', async () => {
    const cdp = fakeConnection()
    const tracker = new PageUiTracker(cdp.connection)
    await tracker.ensureTargetDiscovery()
    await tracker.ensureTargetDiscovery()
    cdp.bumpEpoch()
    await tracker.ensureTargetDiscovery()
    expect(cdp.calls).toHaveLength(2)
  })

  it('filters page events to the page session', () => {
    const cdp = fakeConnection()
    const tracker = new PageUiTracker(cdp.connection)
    expect(tracker.onPageEvent(1, 'Fetch.authRequired', () => {})).toBeNull()
    tracker.bindPage(1, 'S1')
    const got: unknown[] = []
    const off = tracker.onPageEvent(1, 'Fetch.authRequired', (p) => got.push(p))
    cdp.emitSession('Fetch.authRequired', { n: 1 }, 'S1')
    cdp.emitSession('Fetch.authRequired', { n: 2 }, 'S2')
    off?.()
    cdp.emitSession('Fetch.authRequired', { n: 3 }, 'S1')
    expect(got).toEqual([{ n: 1 }])
  })

  it('reports unsupported when the transport cannot tag sessions', () => {
    const tracker = new PageUiTracker({
      connectionEpoch: () => 0,
      Target: { on: () => () => {} },
    } as unknown as CdpConnection)
    expect(tracker.supported).toBe(false)
  })
})

describe('PageUiTracker pending navigations', () => {
  it('tracks a main-frame navigation until it commits or stops', () => {
    const cdp = fakeConnection()
    const tracker = new PageUiTracker(cdp.connection)
    tracker.bindPage(3, 'S3', 'T3')
    cdp.emitSession(
      'Page.frameStartedNavigating',
      {
        frameId: 'T3',
        url: 'https://slow.test/',
        navigationType: 'differentDocument',
      },
      'S3',
    )
    expect(tracker.pendingNavigation(3)).toMatchObject({
      url: 'https://slow.test/',
    })
    // A subframe and a same-document navigation do not hold the page.
    cdp.emitSession(
      'Page.frameNavigated',
      { frame: { id: 'child', parentId: 'T3' } },
      'S3',
    )
    expect(tracker.pendingNavigation(3)).toBeDefined()
    cdp.emitSession('Page.frameNavigated', { frame: { id: 'T3' } }, 'S3')
    expect(tracker.pendingNavigation(3)).toBeUndefined()

    cdp.emitSession(
      'Page.frameStartedNavigating',
      {
        frameId: 'T3',
        url: 'https://file.test/x',
        navigationType: 'differentDocument',
      },
      'S3',
    )
    cdp.emitSession('Page.frameStoppedLoading', { frameId: 'T3' }, 'S3')
    expect(tracker.pendingNavigation(3)).toBeUndefined()

    cdp.emitSession(
      'Page.frameStartedNavigating',
      {
        frameId: 'T3',
        url: 'https://a.test/#b',
        navigationType: 'sameDocument',
      },
      'S3',
    )
    expect(tracker.pendingNavigation(3)).toBeUndefined()
  })

  it('reports a page leaving its document: navigation start, detach or close', () => {
    const cdp = fakeConnection()
    const tracker = new PageUiTracker(cdp.connection)
    tracker.bindPage(3, 'S3', 'T3')
    tracker.bindPage(4, 'S4', 'T4')
    const changed: string[] = []
    const stop3 = tracker.onPageChange(3, () => changed.push('3'))
    tracker.onPageChange(4, () => changed.push('4'))
    const navigate = (frameId: string, sid: string, type: string) =>
      cdp.emitSession(
        'Page.frameStartedNavigating',
        { frameId, url: 'https://x.test/', navigationType: type },
        sid,
      )
    navigate('T3', 'S3', 'sameDocument')
    navigate('child', 'S3', 'differentDocument')
    expect(changed).toEqual([])
    navigate('T3', 'S3', 'differentDocument')
    expect(changed).toEqual(['3'])
    cdp.emitRoot('Target.detachedFromTarget', { sessionId: 'S4' })
    expect(changed).toEqual(['3', '4'])
    stop3()
    tracker.forgetPage(3)
    expect(changed).toEqual(['3', '4'])
  })
})
