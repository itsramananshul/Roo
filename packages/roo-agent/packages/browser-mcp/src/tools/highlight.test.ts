import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { executeTool } from './framework'
import {
  highlight,
  OVERLAY_FN,
  PAGE_RECT_FN,
  PAGE_VISIBLE_RECT_FN,
} from './highlight'

function fakeBrowser(
  options: {
    crossFrameRef?: string
    scroll?: { x: number; y: number }
    rendered?: boolean
  } = {},
) {
  const calls: Array<[string, unknown]> = []
  const frameSession = { DOM: { scrollIntoViewIfNeeded: async () => ({}) } }
  const pageSession = {
    Page: {
      getFrameTree: async () => ({ frameTree: { frame: { id: 'main' } } }),
      createIsolatedWorld: async (params: unknown) => {
        calls.push(['Page.createIsolatedWorld', params])
        return { executionContextId: 42 }
      },
    },
    DOM: {
      scrollIntoViewIfNeeded: async (params: unknown) => {
        calls.push(['DOM.scrollIntoViewIfNeeded', params])
      },
      resolveNode: async (params: {
        backendNodeId: number
        executionContextId: number
      }) => {
        calls.push(['DOM.resolveNode', params])
        return { object: { objectId: `iso-${params.backendNodeId}` } }
      },
      getContentQuads: async () => ({ quads: [] }),
    },
    Runtime: {
      callFunctionOn: async (params: {
        arguments: unknown[]
        functionDeclaration?: string
      }) => {
        calls.push(['Runtime.callFunctionOn', params])
        if (params.functionDeclaration?.includes('getClientRects')) {
          return { result: { value: options.rendered ?? true } }
        }
        return {
          result: {
            value: (params.arguments[0] as { value: unknown[] }).value.length,
          },
        }
      },
      evaluate: async (params: { expression: string }) => {
        calls.push(['Runtime.evaluate', params.expression])
        return { result: { value: options.scroll } }
      },
    },
  }
  const refs = new Map([
    ['e1', { ref: 'e1', role: 'button', name: 'Checkout', backendNodeId: 11 }],
    ['e2', { ref: 'e2', role: 'link', name: 'Help', backendNodeId: 12 }],
  ])
  const browser = {
    pages: {
      getSession: async () => ({ session: pageSession }),
      getInfo: () => undefined,
    },
    observe: () => ({
      lastRefs: { get: (ref: string) => refs.get(ref) },
      resolveRef: async (ref: string) => ({
        session: ref === options.crossFrameRef ? frameSession : pageSession,
        backendNodeId: refs.get(ref)?.backendNodeId ?? 0,
      }),
    }),
  } as unknown as BrowserSession
  return { browser, calls }
}

describe('highlight tool', () => {
  it('draws refs and boxes in an isolated world', async () => {
    const { browser, calls } = fakeBrowser()
    const result = await executeTool(
      highlight,
      {
        page: 1,
        targets: [
          { ref: 'e1' },
          { ref: 'e2', label: 'Get help here' },
          { x: 10, y: 20, width: 30, height: 40, label: 'Chart' },
        ],
        color: '#2563eb',
      },
      { session: browser },
    )
    expect(result.isError).toBeFalsy()
    expect(result.structuredContent).toEqual({ page: 1, shown: 3 })
    expect(calls[0]).toEqual([
      'Page.createIsolatedWorld',
      { frameId: 'main', worldName: 'roo-highlight' },
    ])
    expect(calls).toContainEqual([
      'DOM.scrollIntoViewIfNeeded',
      { backendNodeId: 11 },
    ])
    const scrolls = calls.filter(
      ([name]) => name === 'DOM.scrollIntoViewIfNeeded',
    )
    expect(scrolls).toHaveLength(1)
    const draw = calls.find(
      ([name, value]) =>
        name === 'Runtime.callFunctionOn' &&
        (value as { functionDeclaration: string }).functionDeclaration ===
          OVERLAY_FN,
    )?.[1] as {
      executionContextId: number
      functionDeclaration: string
      arguments: Array<{ value?: unknown; objectId?: string }>
    }
    expect(draw.executionContextId).toBe(42)
    expect(draw.functionDeclaration).toBe(OVERLAY_FN)
    expect(draw.functionDeclaration).toContain(
      "host.setAttribute('popover','manual')",
    )
    expect(draw.functionDeclaration).toContain('host.showPopover()')
    expect(draw.arguments[0]?.value).toEqual([
      { arg: 0, label: 'Checkout' },
      { arg: 1, label: 'Get help here' },
      { arg: null, x: 10, y: 20, width: 30, height: 40, label: 'Chart' },
    ])
    expect(draw.arguments[1]?.value).toBe('#2563eb')
    expect(draw.arguments.slice(4)).toEqual([
      { objectId: 'iso-11' },
      { objectId: 'iso-12' },
    ])
  })

  it('anchors boxes to where the page was before it scrolled for a ref', async () => {
    const { browser, calls } = fakeBrowser({ scroll: { x: 5, y: 100 } })
    await executeTool(
      highlight,
      {
        page: 1,
        targets: [
          { x: 10, y: 20, width: 30, height: 40, label: 'Chart' },
          { ref: 'e1' },
        ],
      },
      { session: browser },
    )
    const draw = calls.find(
      ([name, value]) =>
        name === 'Runtime.callFunctionOn' &&
        (value as { functionDeclaration: string }).functionDeclaration ===
          OVERLAY_FN,
    )?.[1] as { arguments: Array<{ value?: unknown }> } | undefined
    expect(draw?.arguments[0]?.value).toEqual([
      { arg: null, x: 15, y: 120, width: 30, height: 40, label: 'Chart' },
      { arg: 0, label: 'Checkout' },
    ])
  })

  it('reports a hidden element as skipped and draws nothing for it', async () => {
    const { browser, calls } = fakeBrowser({ rendered: false })
    const result = await executeTool(
      highlight,
      { page: 1, targets: [{ ref: 'e1', label: 'Export file' }] },
      { session: browser },
    )
    expect(result.isError).toBe(true)
    expect(String((result.content[0] as { text: string }).text)).toContain(
      'e1 (not rendered)',
    )
    expect(
      calls.some(
        ([name, value]) =>
          name === 'Runtime.callFunctionOn' &&
          (value as { functionDeclaration: string }).functionDeclaration ===
            OVERLAY_FN,
      ),
    ).toBe(false)
  })

  it('skips refs inside cross-site frames', async () => {
    const { browser } = fakeBrowser({ crossFrameRef: 'e2' })
    const result = await executeTool(
      highlight,
      { page: 1, targets: [{ ref: 'e1' }, { ref: 'e2' }] },
      { session: browser },
    )
    expect(result.structuredContent).toMatchObject({
      shown: 1,
      skipped: ['e2 (inside a cross-site frame)'],
    })
  })

  it('clears overlays', async () => {
    const { browser, calls } = fakeBrowser()
    const result = await executeTool(
      highlight,
      { page: 1, action: 'clear' },
      { session: browser },
    )
    expect(result.structuredContent).toEqual({ page: 1, cleared: true })
    expect(String(calls[0]?.[1])).toContain('data-roo-highlight')
  })

  it('validates targets', async () => {
    const { browser } = fakeBrowser()
    expect(
      (await executeTool(highlight, { page: 1 }, { session: browser })).isError,
    ).toBe(true)
    expect(
      (
        await executeTool(
          highlight,
          { page: 1, targets: [{ x: 1, y: 2 }] },
          { session: browser },
        )
      ).isError,
    ).toBe(true)
    expect(
      (
        await executeTool(
          highlight,
          { page: 1, targets: [{ ref: 'e1' }], color: 'red' },
          { session: browser },
        )
      ).isError,
    ).toBe(true)
  })
})

interface OverlayElement {
  style: Record<string, string>
  textContent: string
  children: OverlayElement[]
  shadow?: { children: OverlayElement[] }
  offsetHeight: number
  readonly offsetWidth: number
  isConnected: boolean
  setAttribute(): void
  appendChild(child: OverlayElement): void
  attachShadow(): { appendChild(child: OverlayElement): void }
  remove(): void
}

function overlayBoxes(
  specs: Array<Record<string, unknown>>,
  width: number,
  height: number,
): OverlayElement[] {
  const created: OverlayElement[] = []
  const make = (): OverlayElement => {
    const element: OverlayElement = {
      style: {},
      textContent: '',
      children: [],
      offsetHeight: 20,
      get offsetWidth() {
        return this.textContent ? Math.min(320, this.textContent.length * 7) : 0
      },
      isConnected: true,
      setAttribute() {},
      appendChild(child) {
        this.children.push(child)
      },
      attachShadow() {
        const shadow = { children: [] as OverlayElement[] }
        element.shadow = shadow
        return {
          appendChild(child) {
            shadow.children.push(child)
          },
        }
      },
      remove() {},
    }
    return element
  }
  const document = {
    createElement: () => {
      const element = make()
      created.push(element)
      return element
    },
    documentElement: { appendChild() {} },
    querySelectorAll: () => [],
  }
  const window = {
    innerWidth: width,
    innerHeight: height,
    scrollX: 0,
    scrollY: 0,
  }
  const run = new Function(
    'window',
    'document',
    'location',
    'addEventListener',
    'removeEventListener',
    'setInterval',
    'clearInterval',
    'setTimeout',
    'clearTimeout',
    'requestAnimationFrame',
    `return ${OVERLAY_FN}`,
  )(
    window,
    document,
    { href: 'https://shop.test/' },
    () => {},
    () => {},
    () => 1,
    () => {},
    () => 1,
    () => {},
    () => {},
  ) as (specs: unknown, color: string, duration: number, attr: string) => number
  run(specs, '#f97316', 0, 'data-roo-highlight')
  return created.find((element) => element.shadow)?.shadow?.children ?? []
}

describe('highlight labels stay inside the window', () => {
  it('moves a label back from the right edge and keeps it on a tall element', () => {
    const boxes = overlayBoxes(
      [
        {
          arg: null,
          x: 900,
          y: 40,
          width: 30,
          height: 30,
          label: 'Click here to close the panel',
        },
        {
          arg: null,
          x: 0,
          y: 0,
          width: 200,
          height: 600,
          label: 'Side bar',
        },
      ],
      960,
      600,
    )
    const [rightBox, tallBox] = boxes
    const rightLabel = rightBox?.children[0]
    expect(rightLabel).toBeDefined()
    const boxLeft = Number.parseFloat(rightBox?.style.left ?? '')
    const labelLeft = Number.parseFloat(rightLabel?.style.left ?? '')
    expect(labelLeft).toBeLessThan(-3)
    expect(boxLeft + labelLeft).toBeGreaterThanOrEqual(4)
    expect(
      boxLeft + labelLeft + (rightLabel?.offsetWidth ?? 0),
    ).toBeLessThanOrEqual(956)

    const tallLabel = tallBox?.children[0]
    expect(tallLabel?.style.top).toBe('3px')
  })
})

describe('where the outline of an element goes', () => {
  const box = (left: number, top: number, width: number, height: number) => ({
    getBoundingClientRect: () => ({ left, top, width, height }),
  })
  const page = {}
  const pageRect = new Function(
    'window',
    'getComputedStyle',
    `return ${PAGE_RECT_FN}`,
  )(page, () => ({ paddingLeft: '0px', paddingTop: '0px' }))
  const button = (frameElement: unknown) => ({
    ...box(8, 260, 60, 30),
    ownerDocument: { defaultView: { frameElement } },
  })

  it('counts from the page, also for an element inside a frame', () => {
    const frame = {
      ...box(8, 105, 302, 462),
      offsetWidth: 302,
      offsetHeight: 462,
      clientLeft: 1,
      clientTop: 1,
      ownerDocument: { defaultView: page },
    }
    expect(pageRect(button(frame))).toEqual({
      left: 17,
      top: 366,
      width: 60,
      height: 30,
    })
  })

  it('has no place for an element in a frame it cannot see into', () => {
    expect(pageRect(button(null))).toBeUndefined()
  })
})

describe('the visible part of a highlighted element', () => {
  const PLAIN = {
    position: 'static',
    display: 'block',
    overflowX: 'visible',
    overflowY: 'visible',
    transform: 'none',
    translate: 'none',
    scale: 'none',
    rotate: 'none',
    perspective: 'none',
    filter: 'none',
    backdropFilter: 'none',
    contain: 'none',
    willChange: 'auto',
  }
  type Style = Partial<typeof PLAIN>
  type Box = [left: number, top: number, width: number, height: number]
  const SCROLLS: Style = { overflowX: 'auto', overflowY: 'auto' }

  const visibleOnPage = (
    chain: Array<{ box: Box; style?: Style; border?: number }>,
  ) => {
    const computed = (el: { style: typeof PLAIN }) => el.style
    const page = { getComputedStyle: computed }
    const documentElement = { style: PLAIN }
    const ownerDocument: Record<string, unknown> = {
      documentElement,
      defaultView: page,
    }
    let el: Record<string, unknown> = documentElement
    chain.forEach(({ box, style, border = 0 }, index) => {
      const [left, top, width, height] = box
      el = {
        ownerDocument,
        parentElement: el,
        style: { ...PLAIN, ...style },
        matches: () => false,
        getRootNode: () => ownerDocument,
        getBoundingClientRect: () => ({
          left,
          top,
          width,
          height,
          right: left + width,
          bottom: top + height,
        }),
        offsetWidth: width,
        offsetHeight: height,
        clientLeft: border,
        clientTop: border,
        clientWidth: width - 2 * border,
        clientHeight: height - 2 * border,
      }
      if (index === 0) ownerDocument.body = el
    })
    const fn = new Function(
      'window',
      'getComputedStyle',
      `return ${PAGE_VISIBLE_RECT_FN}`,
    )(page, computed)
    return fn(el)
  }

  it('is nothing for a row scrolled out of its list', () => {
    expect(
      visibleOnPage([
        { box: [0, 0, 800, 3000] },
        { box: [8, 50, 302, 132], style: SCROLLS, border: 1 },
        { box: [9, 280, 60, 30] },
      ]),
    ).toBeUndefined()
  })

  it('is the visible part of a row cut off by its list', () => {
    expect(
      visibleOnPage([
        { box: [0, 0, 800, 3000] },
        { box: [8, 50, 302, 132], style: SCROLLS, border: 1 },
        { box: [9, 170, 60, 30] },
      ]),
    ).toEqual({ left: 9, top: 170, width: 60, height: 11 })
  })
})
