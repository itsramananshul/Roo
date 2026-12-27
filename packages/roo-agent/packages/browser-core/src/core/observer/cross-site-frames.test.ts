import { describe, expect, test } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import type { CdpConnection } from '../connection'
import type { PageManager } from '../pages'
import type { AXNode } from '../snapshot/ax-types'
import { FrameRegistry } from './frames'
import { Observer } from './observer'

const FRAME_NODE = 90

function tree(...children: AXNode[]): AXNode[] {
  return [
    {
      nodeId: 'root',
      role: { type: 'role', value: 'RootWebArea' },
      childIds: children.map((child) => child.nodeId),
    },
    ...children,
  ]
}

function button(name: string, backendDOMNodeId: number): AXNode {
  return {
    nodeId: `b${backendDOMNodeId}`,
    role: { type: 'role', value: 'button' },
    name: { type: 'computedString', value: name },
    backendDOMNodeId,
  }
}

/** One process: its accessibility tree, and every node id in it resolves. */
function processSession(
  frameId: string,
  nodes: () => AXNode[],
  loader = () => 'doc',
): ProtocolApi {
  return {
    Target: { setAutoAttach: async () => ({}) },
    Page: {
      getFrameTree: async () => ({
        frameTree: { frame: { id: frameId, loaderId: loader() } },
      }),
    },
    DOM: {
      enable: async () => ({}),
      describeNode: async () => ({ node: { frameId: 'banner' } }),
      resolveNode: async ({ backendNodeId }: { backendNodeId: number }) =>
        nodes().some((node) => node.backendDOMNodeId === backendNodeId)
          ? { object: { objectId: `o${backendNodeId}` } }
          : {},
    },
    Accessibility: {
      enable: async () => ({}),
      getFullAXTree: async () => ({ nodes: nodes() }),
    },
    Runtime: {
      evaluate: async () => ({ result: { value: [] } }),
      callFunctionOn: async () => ({ result: { value: true } }),
      releaseObject: async () => ({}),
    },
  } as unknown as ProtocolApi
}

/** A main page holding a frame of another site, which runs in its own process. */
async function pageWithCrossSiteFrame() {
  const page = {
    nodes: tree(
      {
        nodeId: 'frame',
        role: { type: 'role', value: 'Iframe' },
        backendDOMNodeId: FRAME_NODE,
      },
      button('Delete file 1', 11),
    ),
  }
  const frame = {
    nodes: tree(button('Accept', 10), button('No thanks', 11)),
    loader: 'banner-doc',
  }
  const sessions: Record<string, ProtocolApi> = {
    'page-session': processSession('main', () => page.nodes),
    'frame-session': processSession(
      'banner',
      () => frame.nodes,
      () => frame.loader,
    ),
  }
  const handlers: Record<string, (params: unknown) => void> = {}
  const cdp = {
    Target: {
      on: (event: string, handler: (params: unknown) => void) => {
        handlers[event] = handler
      },
    },
    session: (id: string) => sessions[id],
  } as unknown as CdpConnection
  const registry = new FrameRegistry(cdp)
  const pageSession = sessions['page-session'] as ProtocolApi
  await registry.registerPage(pageSession, 1, 'page-session')
  handlers.attachedToTarget?.({
    sessionId: 'frame-session',
    targetInfo: { type: 'iframe', targetId: 'banner' },
  })
  const pages = {
    getSession: async () => ({ targetId: 'main', session: pageSession }),
  } as unknown as PageManager
  return {
    observer: new Observer(pages, registry, 1),
    page,
    frame,
    removeFrame: () =>
      handlers.detachedFromTarget?.({ sessionId: 'frame-session' }),
  }
}

function refOf(text: string, name: string): string {
  const line = text.split('\n').find((each) => each.includes(`"${name}"`))
  return /ref=(e\d+)/.exec(line ?? '')?.[1] ?? 'none'
}

describe('frames from another site', () => {
  test('a ref of a removed frame is stale, not an element of the main page', async () => {
    const { observer, removeFrame } = await pageWithCrossSiteFrame()
    const ref = refOf((await observer.snapshot()).text, 'No thanks')
    expect((await observer.resolveRef(ref)).backendNodeId).toBe(11)

    removeFrame()

    await expect(observer.resolveRef(ref)).rejects.toThrow(/Stale ref/)
  })

  test('a cross-site frame stays listed after its old session detaches', async () => {
    const handlers: Record<string, (params: unknown, parent?: string) => void> =
      {}
    const rootHandlers: Record<string, (params: unknown) => void> = {}
    const session = new Proxy(
      {},
      {
        get: () =>
          new Proxy(
            {},
            {
              get: () => async () => ({}),
            },
          ),
      },
    ) as ProtocolApi
    const registry = new FrameRegistry({
      Target: {
        on: (event: string, handler: (params: unknown) => void) => {
          rootHandlers[event] = handler
        },
      },
      session: () => session,
      onSessionEvent: (
        event: string,
        handler: (params: unknown, parent?: string) => void,
      ) => {
        handlers[event] = handler
      },
    } as unknown as CdpConnection)
    await registry.registerPage(session, 1, 'page')
    const attach = handlers['Target.attachedToTarget']
    attach?.(
      {
        sessionId: 'old',
        targetInfo: { type: 'iframe', targetId: 'frame' },
      },
      'page',
    )
    attach?.(
      {
        sessionId: 'new',
        targetInfo: { type: 'iframe', targetId: 'frame' },
      },
      'page',
    )
    rootHandlers.detachedFromTarget?.({ sessionId: 'old' })
    expect(registry.ownFrameIds(1)).toEqual(['frame'])
    expect(registry.resolveFrameTarget(1, 'frame').frameSession).toBe('new')
  })

  test('a ref is stale once the frame shows another page', async () => {
    const { observer, frame } = await pageWithCrossSiteFrame()
    const ref = refOf((await observer.snapshot()).text, 'No thanks')

    frame.nodes = tree(button('Pay', 11))
    frame.loader = 'other-doc'

    await expect(observer.resolveRef(ref)).rejects.toThrow(/Stale ref/)
  })

  test('refs in the frame stay the same when the frame shows a new button', async () => {
    const { observer, frame } = await pageWithCrossSiteFrame()
    const ref = refOf((await observer.snapshot()).text, 'No thanks')

    frame.nodes = tree(button('Clear', 12), ...frame.nodes.slice(1))
    const after = await observer.snapshot()

    expect(refOf(after.text, 'No thanks')).toBe(ref)
    expect((await observer.resolveRef(ref)).backendNodeId).toBe(11)
  })
})

describe('a script that frames run first', () => {
  /** Records every command per session; frames attach held, as asked for. */
  function heldFrames() {
    const log: string[] = []
    const session = (id: string) =>
      new Proxy(
        {},
        {
          get: (_target, domain: string) =>
            new Proxy(
              {},
              {
                get:
                  (_domain, method: string) =>
                  async (params?: { source?: string }) => {
                    log.push(
                      `${id} ${domain}.${method}${params?.source ? ` ${params.source}` : ''}`,
                    )
                  },
              },
            ),
        },
      ) as ProtocolApi
    let attached: (params: unknown, parent: string) => void = () => {}
    const registry = new FrameRegistry({
      Target: { on: () => {} },
      session,
      onSessionEvent: (_event: string, handler: typeof attached) => {
        attached = handler
      },
    } as unknown as CdpConnection)
    const attach = (parent: string, id: string, type = 'iframe') => {
      log.length = 0
      attached(
        {
          sessionId: id,
          targetInfo: { type, targetId: `${id}-target` },
          waitingForDebugger: true,
        },
        parent,
      )
      return [...log]
    }
    return { registry, session, attach }
  }

  test('reaches a held frame, and a frame inside it, before they go on', async () => {
    const { registry, session, attach } = heldFrames()
    await registry.registerPage(session('page'), 1, 'page')
    await registry.runFirstInFrames(1, 'mute()')
    for (const [parent, id] of [
      ['page', 'player'],
      ['player', 'advert'],
    ] as const) {
      expect(attach(parent, id)).toEqual([
        `${id} Page.enable`,
        `${id} Page.addScriptToEvaluateOnNewDocument mute()`,
        `${id} Target.setAutoAttach`,
        `${id} Runtime.runIfWaitingForDebugger`,
      ])
    }
  })

  test('lets held workers go on, and leaves the frames of other pages alone', async () => {
    const { registry, session, attach } = heldFrames()
    await registry.registerPage(session('page'), 1, 'page')
    await registry.registerPage(session('other'), 2, 'other')
    await registry.runFirstInFrames(1, 'mute()')
    expect(attach('page', 'worker', 'worker')).toEqual([
      'worker Runtime.runIfWaitingForDebugger',
    ])
    expect(attach('other', 'frame')).toEqual([
      'frame Target.setAutoAttach',
      'frame Runtime.runIfWaitingForDebugger',
    ])
  })
})

/** A session whose frame tree and accessibility tree are given by the test. */
function richProcess(options: {
  rootId: string
  loader: string
  url: string
  children?: { id: string; loader: string; url: string }[]
  ax: (frameId?: string) => AXNode[] | undefined
  framesOf?: Record<number, string>
  onAutoAttach?: () => void
}): ProtocolApi {
  const children = options.children ?? []
  return {
    Target: {
      setAutoAttach: async () => {
        options.onAutoAttach?.()
        return {}
      },
    },
    Page: {
      getFrameTree: async () => ({
        frameTree: {
          frame: {
            id: options.rootId,
            loaderId: options.loader,
            url: options.url,
          },
          ...(children.length > 0 && {
            childFrames: children.map((child) => ({
              frame: {
                id: child.id,
                loaderId: child.loader,
                url: child.url,
              },
            })),
          }),
        },
      }),
    },
    DOM: {
      enable: async () => ({}),
      describeNode: async ({ backendNodeId }: { backendNodeId: number }) => {
        const frameId = options.framesOf?.[backendNodeId]
        return {
          node: frameId ? { contentDocument: { frameId } } : {},
        }
      },
      resolveNode: async () => ({}),
    },
    Accessibility: {
      enable: async () => ({}),
      getFullAXTree: async ({ frameId }: { frameId?: string } = {}) => {
        const nodes = options.ax(frameId)
        if (nodes === undefined)
          throw new Error('No such frame in this session')
        return { nodes }
      },
    },
    Runtime: {
      evaluate: async () => ({ result: { value: [] } }),
      callFunctionOn: async () => ({ result: { value: true } }),
      releaseObject: async () => ({}),
    },
  } as unknown as ProtocolApi
}

describe('frames inside a frame of another site', () => {
  test('shows a same-site frame and a srcdoc frame of a cross-site frame', async () => {
    const main = richProcess({
      rootId: 'main',
      loader: 'main-doc',
      url: 'http://a.test/',
      ax: (frameId) => {
        if (frameId !== undefined) return undefined
        return tree({
          nodeId: 'frame',
          role: { type: 'role', value: 'Iframe' },
          backendDOMNodeId: 100,
        })
      },
      framesOf: { 100: 'banner' },
    })
    const banner = richProcess({
      rootId: 'banner',
      loader: 'banner-doc',
      url: 'http://b.test/mid',
      children: [
        { id: 'leaf', loader: 'leaf-doc', url: '/leaf' },
        { id: 'sd', loader: 'sd-doc', url: 'about:srcdoc' },
      ],
      ax: (frameId) => {
        if (frameId === 'leaf') return tree(button('Leaf button', 301))
        if (frameId === 'sd') return tree(button('Srcdoc button', 302))
        if (frameId !== undefined) return undefined
        return tree(
          button('Mid', 201),
          {
            nodeId: 'same',
            role: { type: 'role', value: 'Iframe' },
            name: { type: 'computedString', value: 'same' },
            backendDOMNodeId: 202,
          },
          {
            nodeId: 'sd',
            role: { type: 'role', value: 'Iframe' },
            name: { type: 'computedString', value: 'sd' },
            backendDOMNodeId: 203,
          },
        )
      },
      framesOf: { 202: 'leaf', 203: 'sd' },
    })
    const sessions: Record<string, ProtocolApi> = {
      'page-session': main,
      'frame-session': banner,
    }
    const handlers: Record<string, (params: unknown) => void> = {}
    const cdp = {
      Target: {
        on: (event: string, handler: (params: unknown) => void) => {
          handlers[event] = handler
        },
      },
      session: (id: string) => sessions[id],
    } as unknown as CdpConnection
    const registry = new FrameRegistry(cdp)
    await registry.registerPage(main, 1, 'page-session')
    handlers.attachedToTarget?.({
      sessionId: 'frame-session',
      targetInfo: { type: 'iframe', targetId: 'banner' },
    })
    const pages = {
      getSession: async () => ({ targetId: 'main', session: main }),
    } as unknown as PageManager

    const { text } = await new Observer(pages, registry, 1).snapshot()

    expect(text).toContain('- button "Mid" [ref=')
    expect(text).toContain('- button "Leaf button" [ref=')
    expect(text).toContain('- button "Srcdoc button" [ref=')
  })

  test('attaches a cross-site frame nested inside another cross-site frame', async () => {
    const handlers: Record<string, (params: unknown) => void> = {}
    const main = richProcess({
      rootId: 'main',
      loader: 'main-doc',
      url: 'http://a.test/',
      ax: (frameId) => {
        if (frameId !== undefined) return undefined
        return tree({
          nodeId: 'frame',
          role: { type: 'role', value: 'Iframe' },
          backendDOMNodeId: 100,
        })
      },
      framesOf: { 100: 'banner' },
    })
    const banner = richProcess({
      rootId: 'banner',
      loader: 'banner-doc',
      url: 'http://b.test/mid',
      ax: (frameId) => {
        if (frameId !== undefined) return undefined
        return tree({
          nodeId: 'other',
          role: { type: 'role', value: 'Iframe' },
          name: { type: 'computedString', value: 'other' },
          backendDOMNodeId: 204,
        })
      },
      framesOf: { 204: 'advert' },
      onAutoAttach: () =>
        handlers.attachedToTarget?.({
          sessionId: 'advert-session',
          targetInfo: { type: 'iframe', targetId: 'advert' },
        }),
    })
    const advert = richProcess({
      rootId: 'advert',
      loader: 'advert-doc',
      url: 'http://c.test/leaf',
      ax: (frameId) => {
        if (frameId !== undefined) return undefined
        return tree(button('Nested button', 303))
      },
    })
    const sessions: Record<string, ProtocolApi> = {
      'page-session': main,
      'frame-session': banner,
      'advert-session': advert,
    }
    const cdp = {
      Target: {
        on: (event: string, handler: (params: unknown) => void) => {
          handlers[event] = handler
        },
      },
      session: (id: string) => sessions[id],
    } as unknown as CdpConnection
    const registry = new FrameRegistry(cdp)
    await registry.registerPage(main, 1, 'page-session')
    handlers.attachedToTarget?.({
      sessionId: 'frame-session',
      targetInfo: { type: 'iframe', targetId: 'banner' },
    })
    const pages = {
      getSession: async () => ({ targetId: 'main', session: main }),
    } as unknown as PageManager

    const { text } = await new Observer(pages, registry, 1).snapshot()

    expect(text).toContain('- iframe "other"')
    expect(text).toContain('- button "Nested button" [ref=')
  })
})
