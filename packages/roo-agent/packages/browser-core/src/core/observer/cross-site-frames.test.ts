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
      'frame Runtime.runIfWaitingForDebugger',
    ])
  })
})
