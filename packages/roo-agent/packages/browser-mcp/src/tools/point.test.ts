import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { executeTool } from './framework'
import { cancelPick, pickElement, point, pointTiming } from './point'
import { endPageWork } from './run-end'

/**
 * A fake tab: CDP calls answer from `answers` (default `{}`), page events are
 * delivered by `emit`, and every call is logged so the test can check the
 * picker was switched on and off.
 */
function fakeTab(zoom = 1) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  let inspectMode = 'none'
  const handlers = new Map<string, Set<(params: unknown) => void>>()
  const answers: Record<string, (params: Record<string, unknown>) => unknown> =
    {
      // Chromium refuses every mode, 'none' too, without a highlightConfig.
      'Overlay.setInspectMode': ({ mode, highlightConfig }) => {
        if (!highlightConfig) {
          throw new Error(
            'Internal error: highlight configuration parameter is missing',
          )
        }
        inspectMode = String(mode)
      },
      'Page.getFrameTree': () => ({ frameTree: { frame: { id: 'F1' } } }),
      'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
      'Accessibility.getPartialAXTree': ({ backendNodeId }) => ({
        nodes: [
          {
            nodeId: '1',
            backendDOMNodeId: backendNodeId,
            ignored: false,
            role: { value: backendNodeId === 41 ? 'StaticText' : 'button' },
            name: { value: 'Sign in' },
          },
        ],
      }),
      'DOM.resolveNode': ({ backendNodeId }) => ({
        object: { objectId: `node-${backendNodeId}` },
      }),
      'Runtime.callFunctionOn': ({ functionDeclaration }) => {
        const fn = String(functionDeclaration)
        if (fn.includes('getRootNode')) return { result: { objectId: 'chain' } }
        if (fn.includes('getBoundingClientRect')) {
          return {
            result: {
              value: {
                tag: 'span',
                text: 'Sign in',
                x: 20,
                y: 30,
                width: 60,
                height: 20,
              },
            },
          }
        }
        return { result: { value: true } }
      },
      'Runtime.getProperties': () => ({
        result: [
          { name: '0', value: { objectId: 'a41' } },
          { name: '1', value: { objectId: 'a40' } },
          { name: 'length', value: { value: 2 } },
        ],
      }),
      'DOM.describeNode': ({ objectId }) => ({
        node: { backendNodeId: Number(String(objectId).slice(1)) },
      }),
      'Page.getLayoutMetrics': () => ({
        cssLayoutViewport: {
          pageX: 0,
          pageY: 100,
          clientWidth: 800,
          clientHeight: 600,
        },
        cssVisualViewport: { zoom },
      }),
      'Page.captureScreenshot': () => ({ data: 'UE5H' }),
      'Runtime.evaluate': ({ expression }) =>
        expression === 'location.href'
          ? { result: { value: 'https://app.example/settings' } }
          : { result: {} },
    }
  const protocol = new Proxy(
    {},
    {
      get: (_target, domain: string) =>
        new Proxy(
          {},
          {
            get:
              (_inner, name: string) =>
              async (params: Record<string, unknown> = {}) => {
                const method = `${domain}.${name}`
                calls.push({ method, params })
                return answers[method]?.(params) ?? {}
              },
          },
        ),
    },
  )
  // The span the user clicked (41) sits inside the button that has a ref (40).
  const byRef = new Map([
    [
      'e7',
      {
        ref: 'e7',
        backendNodeId: 40,
        role: 'button',
        name: 'Sign in',
        frameId: undefined,
      },
    ],
  ])
  const targetId = `T-${crypto.randomUUID()}`
  const activated: number[] = []
  const session = {
    pages: {
      getSession: async () => ({ session: protocol, sessionId: 'S1' }),
      getInfo: () => ({ targetId }),
      activate: async (pageId: number) => {
        activated.push(pageId)
      },
    },
    pageUi: {
      onPageEvent: (
        _pageId: number,
        method: string,
        handler: (params: unknown) => void,
      ) => {
        const set = handlers.get(method) ?? new Set()
        set.add(handler)
        handlers.set(method, set)
        return () => set.delete(handler)
      },
    },
    observe: () => ({
      snapshot: async () => ({}),
      lastRefs: { byRef },
    }),
  } as unknown as BrowserSession
  const emit = (method: string, params: unknown) => {
    for (const handler of handlers.get(method) ?? []) handler(params)
  }
  const listening = (method: string) => (handlers.get(method)?.size ?? 0) > 0
  const bindingName = () =>
    calls.find((call) => call.method === 'Runtime.addBinding')?.params
      .name as string
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(1)
  }
  return {
    session,
    calls,
    emit,
    listening,
    bindingName,
    until,
    activated,
    inspectMode: () => inspectMode,
  }
}

/** A tab with a cross-site iframe in its own CDP session (S2). */
function fakeFrameTab() {
  const sessions = new Map<
    string,
    {
      calls: Array<{ method: string; params: Record<string, unknown> }>
      inspectMode: string
      protocol: unknown
    }
  >()
  for (const [id, box, role, name] of [
    [
      'S1',
      { tag: 'button', text: 'outer', x: 20, y: 20, width: 160, height: 60 },
      'button',
      'outer',
    ],
    [
      'S2',
      {
        tag: 'button',
        text: 'inner',
        x: 20,
        y: 20,
        width: 160,
        height: 60,
      },
      'button',
      'inner',
    ],
  ] as const) {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    let inspectMode = 'none'
    const answers: Record<
      string,
      (params: Record<string, unknown>) => unknown
    > = {
      'Overlay.setInspectMode': ({ mode, highlightConfig }) => {
        if (!highlightConfig) throw new Error('missing highlightConfig')
        inspectMode = String(mode)
      },
      'Page.getFrameTree': () => ({
        frameTree: { frame: { id: id === 'S1' ? 'F1' : 'F2' } },
      }),
      'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
      'Accessibility.getPartialAXTree': () => ({
        nodes: [
          {
            nodeId: '1',
            backendDOMNodeId: 51,
            ignored: false,
            role: { value: role },
            name: { value: name },
          },
        ],
      }),
      'DOM.resolveNode': ({ backendNodeId }) => ({
        object: { objectId: `node-${String(backendNodeId)}` },
      }),
      'Runtime.callFunctionOn': ({ functionDeclaration }) =>
        String(functionDeclaration).includes('getBoundingClientRect')
          ? { result: { value: box } }
          : { result: { value: true } },
      'Runtime.getProperties': () => ({ result: [] }),
      'DOM.describeNode': ({ objectId }) => ({
        node: { backendNodeId: Number(String(objectId).slice(5)) },
      }),
      'Page.getLayoutMetrics': () => ({
        cssLayoutViewport: {
          pageX: 0,
          pageY: 0,
          clientWidth: 800,
          clientHeight: 600,
        },
        cssVisualViewport: { zoom: 1 },
      }),
      'Page.captureScreenshot': () => ({ data: 'UE5H' }),
      'Runtime.evaluate': () =>
        id === 'S1'
          ? { result: { value: 'https://app.example/settings' } }
          : { result: {} },
    }
    const protocol = new Proxy(
      {},
      {
        get: (_target, domain: string) =>
          new Proxy(
            {},
            {
              get:
                (_inner, method: string) =>
                async (params: Record<string, unknown> = {}) => {
                  const name = `${domain}.${method}`
                  calls.push({ method: name, params })
                  return answers[name]?.(params) ?? {}
                },
            },
          ),
      },
    )
    sessions.set(id, {
      calls,
      get inspectMode() {
        return inspectMode
      },
      protocol,
    })
  }
  const mainOnly = new Map<string, Set<(params: unknown) => void>>()
  const all = new Map<
    string,
    Set<(params: unknown, sessionId: string) => void>
  >()
  const session = {
    pages: {
      getSession: async () => ({
        session: sessions.get('S1')?.protocol,
        sessionId: 'S1',
      }),
    },
    pageSessions: () => [
      { sessionId: 'S1', session: sessions.get('S1')?.protocol },
      { sessionId: 'S2', session: sessions.get('S2')?.protocol },
    ],
    onPageSessionEvent: (
      _pageId: number,
      method: string,
      handler: (params: unknown, sessionId: string) => void,
    ) => {
      const set = all.get(method) ?? new Set()
      set.add(handler)
      all.set(method, set)
      return () => set.delete(handler)
    },
    pageUi: {
      onPageEvent: (
        _pageId: number,
        method: string,
        handler: (params: unknown) => void,
      ) => {
        const set = mainOnly.get(method) ?? new Set()
        set.add(handler)
        mainOnly.set(method, set)
        return () => set.delete(handler)
      },
    },
    observe: () => ({
      snapshot: async () => ({}),
      lastRefs: { byRef: new Map() },
    }),
  } as unknown as BrowserSession
  const emit = (method: string, params: unknown, sessionId = 'S1') => {
    if (sessionId === 'S1') {
      for (const handler of mainOnly.get(method) ?? []) handler(params)
    }
    for (const handler of all.get(method) ?? []) handler(params, sessionId)
  }
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(1)
  }
  const called = (sessionId: string, method: string) =>
    sessions.get(sessionId)?.calls.some((call) => call.method === method)
  const inspectMode = (sessionId: string) =>
    sessions.get(sessionId)?.inspectMode
  return { session, emit, until, called, inspectMode }
}

/** A page with a same-process iframe: its button sits at (20,20) inside a frame at (300,300). */
function fakeFrameOffsetTab() {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const topWindow = {}
  const frameWindow = { frameElement: null as unknown }
  const frameElement = {
    getBoundingClientRect: () => ({
      left: 300,
      top: 300,
      width: 200,
      height: 200,
    }),
    clientLeft: 0,
    clientTop: 0,
    offsetWidth: 200,
    offsetHeight: 200,
    ownerDocument: { defaultView: topWindow },
  }
  frameWindow.frameElement = frameElement
  const inner = {
    localName: 'button',
    innerText: 'inner',
    getBoundingClientRect: () => ({
      left: 20,
      top: 20,
      width: 160,
      height: 60,
    }),
    ownerDocument: { defaultView: frameWindow },
  }
  const protocol = new Proxy(
    {},
    {
      get: (_target, domain: string) =>
        new Proxy(
          {},
          {
            get:
              (_inner, method: string) =>
              async (params: Record<string, unknown> = {}) => {
                const name = `${domain}.${method}`
                calls.push({ method: name, params })
                switch (name) {
                  case 'Page.getFrameTree':
                    return { frameTree: { frame: { id: 'F1' } } }
                  case 'Page.createIsolatedWorld':
                    return { executionContextId: 9 }
                  case 'DOM.resolveNode':
                    return {
                      object: {
                        objectId: `node-${String(params.backendNodeId)}`,
                      },
                    }
                  case 'Runtime.callFunctionOn': {
                    const fn = String(params.functionDeclaration)
                    if (fn.includes('getRootNode'))
                      return { result: { objectId: 'chain' } }
                    if (fn.includes('getBoundingClientRect')) {
                      const run = new Function(
                        'window',
                        'getComputedStyle',
                        `return (${fn}).call(this)`,
                      ) as (
                        this: unknown,
                        window: unknown,
                        getComputedStyle: (el: unknown) => {
                          paddingLeft: string
                          paddingTop: string
                        },
                      ) => unknown
                      return {
                        result: {
                          value: run.call(inner, topWindow, () => ({
                            paddingLeft: '0px',
                            paddingTop: '0px',
                          })),
                        },
                      }
                    }
                    return { result: { value: true } }
                  }
                  case 'Runtime.getProperties':
                    return { result: [] }
                  case 'Accessibility.getPartialAXTree':
                    return {
                      nodes: [
                        {
                          nodeId: '1',
                          backendDOMNodeId: 60,
                          ignored: false,
                          role: { value: 'button' },
                          name: { value: 'inner' },
                        },
                      ],
                    }
                  case 'Page.getLayoutMetrics':
                    return {
                      cssLayoutViewport: {
                        pageX: 0,
                        pageY: 0,
                        clientWidth: 800,
                        clientHeight: 600,
                      },
                      cssVisualViewport: { zoom: 1 },
                    }
                  case 'Page.captureScreenshot':
                    return { data: 'UE5H' }
                  case 'Runtime.evaluate':
                    return params.expression === 'location.href'
                      ? { result: { value: 'https://app.example/settings' } }
                      : { result: {} }
                  default:
                    return {}
                }
              },
          },
        ),
    },
  )
  const byRef = new Map([
    [
      'e9',
      {
        ref: 'e9',
        backendNodeId: 60,
        role: 'button',
        name: 'inner',
        frameId: 'F2',
      },
    ],
  ])
  const session = {
    pages: {
      getSession: async () => ({ session: protocol, sessionId: 'S1' }),
    },
    pageUi: {
      onPageEvent: (
        _pageId: number,
        method: string,
        handler: (params: unknown) => void,
      ) => {
        handlers.set(method, handler)
        return () => handlers.delete(method)
      },
    },
    observe: () => ({
      snapshot: async () => ({}),
      lastRefs: { byRef },
    }),
  } as unknown as BrowserSession
  const handlers = new Map<string, (params: unknown) => void>()
  const emit = (method: string, params: unknown) =>
    handlers.get(method)?.(params)
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(1)
  }
  return { session, emit, until, calls }
}

const methods = (calls: Array<{ method: string }>) =>
  calls.map((call) => call.method)

describe('pickElement', () => {
  it('returns the picked element with the nearest ref, role/name and a crop', async () => {
    const tab = fakeTab()
    const picking = pickElement(tab.session, 1, { prompt: 'the save button' })
    await tab.until(() => methods(tab.calls).includes('Overlay.setInspectMode'))
    expect(
      tab.calls.find((call) => call.method === 'Overlay.setInspectMode')?.params
        .mode,
    ).toBe('searchForNode')
    tab.emit('Overlay.inspectNodeRequested', { backendNodeId: 41 })

    const picked = await picking
    expect(picked).toMatchObject({
      status: 'picked',
      ref: 'e7',
      role: 'button',
      name: 'Sign in',
      url: 'https://app.example/settings',
      tag: 'span',
      bbox: { x: 20, y: 30, width: 60, height: 20 },
      crop: { data: 'UE5H', mimeType: 'image/png' },
    })
    // The crop is the element plus padding, in page coordinates.
    const shot = tab.calls.find(
      (call) => call.method === 'Page.captureScreenshot',
    )
    expect(shot?.params.clip).toEqual({
      x: 8,
      y: 118,
      width: 84,
      height: 44,
      scale: 1,
    })
    // The picker is off and nothing is left listening.
    expect(tab.inspectMode()).toBe('none')
    expect(tab.listening('Overlay.inspectNodeRequested')).toBe(false)
  })

  it('shows the picked element on a zoomed page too', async () => {
    const tab = fakeTab(1.25)
    const picking = pickElement(tab.session, 1)
    await tab.until(() => methods(tab.calls).includes('Overlay.setInspectMode'))
    tab.emit('Overlay.inspectNodeRequested', { backendNodeId: 41 })
    await picking
    const shot = tab.calls.find(
      (call) => call.method === 'Page.captureScreenshot',
    )
    expect(shot?.params.clip).toEqual({
      x: 10,
      y: 147.5,
      width: 105,
      height: 55,
      scale: 1,
    })
  })

  it('falls back to the page listener when frame sessions are unavailable', async () => {
    const tab = fakeTab()
    Object.assign(tab.session, { onPageSessionEvent: () => null })
    const picking = pickElement(tab.session, 1)
    await tab.until(() => methods(tab.calls).includes('Overlay.setInspectMode'))
    tab.emit('Overlay.inspectNodeRequested', { backendNodeId: 41 })
    expect(await picking).toMatchObject({
      status: 'picked',
      ref: 'e7',
      name: 'Sign in',
    })
  })

  it('reports cancelled when the user presses Esc', async () => {
    const tab = fakeTab()
    const picking = pickElement(tab.session, 1)
    await tab.until(() => Boolean(tab.bindingName()))
    tab.emit('Runtime.bindingCalled', { name: 'someone-else', payload: '' })
    tab.emit('Runtime.bindingCalled', { name: tab.bindingName() })
    expect(await picking).toEqual({
      status: 'cancelled',
      reason: 'The user pressed Esc.',
    })
    expect(methods(tab.calls)).toContain('Runtime.removeBinding')
    expect(methods(tab.calls)).toContain('Overlay.setInspectMode')
    expect(tab.inspectMode()).toBe('none')
  })

  it('picks inside a cross-site frame and keeps the click from the page', async () => {
    const tab = fakeFrameTab()
    const picking = pickElement(tab.session, 1, { prompt: 'the inner button' })
    await tab.until(
      () =>
        tab.inspectMode('S1') === 'searchForNode' &&
        tab.inspectMode('S2') === 'searchForNode',
    )
    expect(tab.called('S1', 'Overlay.setInspectMode')).toBe(true)
    expect(tab.called('S2', 'Overlay.setInspectMode')).toBe(true)
    tab.emit('Overlay.inspectNodeRequested', { backendNodeId: 51 }, 'S2')
    const picked = await Promise.race([
      picking,
      Bun.sleep(300).then(() => 'stuck' as const),
    ])
    expect(picked).not.toBe('stuck')
    if (picked === 'stuck') return
    expect(picked).toMatchObject({
      status: 'picked',
      role: 'button',
      name: 'inner',
    })
    expect(tab.inspectMode('S1')).toBe('none')
    expect(tab.inspectMode('S2')).toBe('none')
  })

  it('uses page coordinates and the frame ref for a same-site iframe pick', async () => {
    const tab = fakeFrameOffsetTab()
    const picking = pickElement(tab.session, 1)
    await tab.until(() => methods(tab.calls).includes('Overlay.setInspectMode'))
    tab.emit('Overlay.inspectNodeRequested', { backendNodeId: 60 })
    const picked = await picking
    expect(picked).toMatchObject({
      status: 'picked',
      ref: 'e9',
      role: 'button',
      name: 'inner',
      bbox: { x: 320, y: 320, width: 160, height: 60 },
      crop: { data: 'UE5H', mimeType: 'image/png' },
    })
    const shot = tab.calls.find(
      (call) => call.method === 'Page.captureScreenshot',
    )
    expect(shot?.params.clip).toEqual({
      x: 308,
      y: 308,
      width: 184,
      height: 84,
      scale: 1,
    })
    // The node is resolved in the top frame's world, so its rect can walk
    // through the frame's position instead of stopping at the frame's window.
    expect(
      tab.calls.some(
        (call) =>
          call.method === 'DOM.resolveNode' &&
          call.params.executionContextId === 9,
      ),
    ).toBe(true)
  })

  it('ends the pick when the page navigates, so clicks are not swallowed', async () => {
    const tab = fakeTab()
    const picking = pickElement(tab.session, 1)
    await tab.until(() => methods(tab.calls).includes('Overlay.setInspectMode'))

    tab.emit('Page.frameNavigated', { frame: { id: 'F2', parentId: 'F1' } })
    expect(tab.listening('Overlay.inspectNodeRequested')).toBe(true)

    tab.emit('Page.frameNavigated', { frame: { id: 'F1' } })
    expect(await picking).toEqual({
      status: 'cancelled',
      reason: 'The page changed.',
    })
    expect(tab.inspectMode()).toBe('none')
    expect(tab.listening('Overlay.inspectNodeRequested')).toBe(false)
  })

  it('stops when the signal aborts', async () => {
    const tab = fakeTab()
    const abort = new AbortController()
    const picking = pickElement(tab.session, 1, { signal: abort.signal })
    abort.abort()
    expect((await picking).status).toBe('cancelled')
    expect(tab.listening('Overlay.inspectNodeRequested')).toBe(false)
  })
})

describe('point tool', () => {
  const text = (result: { content: Array<{ type: string; text?: string }> }) =>
    result.content
      .filter((item) => item.type === 'text')
      .map((item) => item.text)
      .join('\n')

  it('returns "still waiting" within the call budget, then the pick on wait', async () => {
    const tab = fakeTab()
    const ctx = { session: tab.session, callBudgetMs: 1 }
    const asked = await executeTool(
      point,
      { page: 3, action: 'ask', prompt: 'the chart' },
      ctx,
    )
    expect(text(asked)).toContain('Still waiting')
    expect(asked.structuredContent).toMatchObject({ status: 'waiting' })
    // The user is shown the tab they are asked to click in.
    expect(tab.activated).toEqual([3])

    const again = await executeTool(point, { page: 3, action: 'ask' }, ctx)
    expect(again.isError).toBe(true)

    tab.emit('Overlay.inspectNodeRequested', { backendNodeId: 41 })
    const waited = await executeTool(point, { page: 3, action: 'wait' }, ctx)
    expect(text(waited)).toContain(
      'The user pointed at button "Sign in" [ref=e7]',
    )
    expect(waited.content.some((item) => item.type === 'image')).toBe(true)
    expect(waited.structuredContent).toMatchObject({
      status: 'picked',
      ref: 'e7',
    })

    const nothing = await executeTool(point, { page: 3, action: 'wait' }, ctx)
    expect(nothing.isError).toBe(true)
  })

  it('cancel switches the picker off', async () => {
    const tab = fakeTab()
    const ctx = { session: tab.session, callBudgetMs: 1 }
    await executeTool(point, { page: 4, action: 'ask' }, ctx)
    const cancelled = await executeTool(
      point,
      { page: 4, action: 'cancel' },
      ctx,
    )
    expect(cancelled.structuredContent).toMatchObject({ status: 'cancelled' })
    await tab.until(() => !tab.listening('Overlay.inspectNodeRequested'))
    expect(tab.listening('Overlay.inspectNodeRequested')).toBe(false)
  })

  it('goes with the run, and the next one may ask again', async () => {
    const tab = fakeTab()
    const ask = () =>
      executeTool(
        point,
        { page: 3, action: 'ask' },
        { session: tab.session, callBudgetMs: 1 },
      )
    expect((await ask()).structuredContent).toMatchObject({ status: 'waiting' })
    await endPageWork(tab.session, 3)
    await tab.until(() => !tab.listening('Overlay.inspectNodeRequested'))
    expect(tab.listening('Overlay.inspectNodeRequested')).toBe(false)
    expect((await ask()).structuredContent).toMatchObject({ status: 'waiting' })
    cancelPick(tab.session, 3)
  })

  it('cancels the picker when the run stops after the tool handed back', async () => {
    const tab = fakeTab()
    const call = new AbortController()
    const stop = new AbortController()
    const asked = await executeTool(
      point,
      { page: 3, action: 'ask', prompt: 'the chart' },
      {
        session: tab.session,
        callBudgetMs: 1,
        signal: call.signal,
        stopSignal: stop.signal,
      },
    )
    expect(asked.structuredContent).toMatchObject({ status: 'waiting' })
    // The end of the call's own request leaves the picker to the user.
    call.abort()
    expect(tab.inspectMode()).toBe('searchForNode')

    stop.abort(new Error('stopped by the user'))
    await tab.until(() => !tab.listening('Overlay.inspectNodeRequested'))
    expect(tab.inspectMode()).toBe('none')

    // The next run may ask again on the same page.
    const again = await executeTool(
      point,
      { page: 3, action: 'ask', prompt: 'the other thing' },
      { session: tab.session, callBudgetMs: 1 },
    )
    expect(again.structuredContent).toMatchObject({ status: 'waiting' })
    cancelPick(tab.session, 3)
  })

  it('goes away with the Stop of a later run that waits on the same picker', async () => {
    const tab = fakeTab()
    const first = new AbortController()
    const second = new AbortController()
    const call = (action: 'ask' | 'wait', stopSignal: AbortSignal) =>
      executeTool(
        point,
        { page: 3, action },
        { session: tab.session, callBudgetMs: 1, stopSignal },
      )
    await call('ask', first.signal)
    const waited = await call('wait', second.signal)
    expect(waited.structuredContent).toMatchObject({ status: 'waiting' })

    second.abort(new Error('stopped by the user'))
    await tab.until(() => !tab.listening('Overlay.inspectNodeRequested'))
    expect(tab.inspectMode()).toBe('none')
  })

  it('checks back in even when the client has no call budget', async () => {
    const tab = fakeTab()
    const saved = pointTiming.checkInMs
    pointTiming.checkInMs = 0
    try {
      const asked = await Promise.race([
        executeTool(
          point,
          { page: 5, action: 'ask' },
          { session: tab.session },
        ),
        Bun.sleep(3_000).then(() => undefined),
      ])
      if (!asked) throw new Error('point is still waiting for the user')
      expect(asked.structuredContent).toMatchObject({ status: 'waiting' })
      await executeTool(
        point,
        { page: 5, action: 'cancel' },
        { session: tab.session },
      )
    } finally {
      pointTiming.checkInMs = saved
    }
  })
})
