import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ScreenshotAnnotation } from '@roo/browser-core/core/screenshot'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { act } from './act'
import { executeTool, type ToolResult } from './framework'
import { clearMarks } from './marks-store'
import { marksFromAnnotations, screenshot_marks } from './screenshot-marks'

const ANNOTATIONS: ScreenshotAnnotation[] = [
  {
    ref: 'e7',
    number: 7,
    role: 'button',
    name: 'Sign in',
    box: { x: 100, y: 40, width: 80, height: 30 },
  },
  {
    ref: 'e3',
    number: 3,
    role: 'textbox',
    name: 'Email',
    box: { x: 10, y: 10, width: 200, height: 20 },
  },
]

interface Calls {
  [method: string]: unknown[][]
}

/** Runs a page function on an iframe of 400x300 at (300, 200), drawn at `scale`. */
function onFrameOwner(declaration: string, scale: number): unknown {
  const iframe = {
    getBoundingClientRect: () => ({
      left: 300,
      top: 200,
      width: 400 * scale,
      height: 300 * scale,
    }),
    offsetWidth: 400,
    offsetHeight: 300,
    clientLeft: 0,
    clientTop: 0,
  }
  return new Function(
    'getComputedStyle',
    `return (${declaration}).call(this)`,
  ).call(iframe, () => ({ paddingLeft: '0px', paddingTop: '0px' }))
}

/**
 * One fake tab: records input calls. Changing `state` navigates; the tab's own
 * address (getInfo) stays the old one, as after a click on a link.
 */
function fakeBrowser(targetId = 'target-1', framed = false, frameScale = 1) {
  const calls: Calls = {}
  const record =
    (method: string) =>
    async (...args: unknown[]) => {
      calls[method] ??= []
      calls[method].push(args)
    }
  const state = {
    url: 'https://app.example/login',
    documentId: 'doc-1',
    scrollX: 0,
    scrollY: 0,
  }
  let lastDocument: typeof state | undefined
  const frameSession = {
    DOM: {
      getContentQuads: async () => ({
        quads: [[10, 20, 30, 20, 30, 40, 10, 40]],
      }),
    },
    Page: {
      getLayoutMetrics: async () => ({
        cssLayoutViewport: {
          clientWidth: 1280,
          clientHeight: 900,
          pageX: 0,
          pageY: 0,
        },
      }),
    },
    Runtime: { callFunctionOn: async () => ({ result: {} }) },
  }
  const pageSession = {
    DOM: {
      getContentQuads: async (params: { backendNodeId: number }) => {
        const annotation = ANNOTATIONS.find(
          (each) => Number(each.ref.slice(1)) === params.backendNodeId,
        )
        if (!annotation) return { quads: [] }
        const left = annotation.box.x
        const top = annotation.box.y - state.scrollY
        const right = left + annotation.box.width
        const bottom = top + annotation.box.height
        return {
          quads: [[left, top, right, top, right, bottom, left, bottom]],
        }
      },
      getFrameOwner: async () => ({ backendNodeId: 99 }),
      resolveNode: async () => ({ object: { objectId: 'owner-99' } }),
    },
    Page: {
      getLayoutMetrics: async () => ({
        cssLayoutViewport: {
          clientWidth: 1280,
          clientHeight: 900,
          pageX: 0,
          pageY: state.scrollY,
        },
      }),
    },
    Runtime: {
      callFunctionOn: async (params: { functionDeclaration?: string }) =>
        framed && params.functionDeclaration?.includes('clientLeft')
          ? {
              result: {
                value: onFrameOwner(params.functionDeclaration, frameScale),
              },
            }
          : { result: {} },
      evaluate: async ({ expression }: { expression: string }) => {
        if (expression.includes('scrollX')) {
          return { result: { value: { x: state.scrollX, y: state.scrollY } } }
        }
        return { result: { value: undefined } }
      },
    },
  }
  const session = {
    screenshot: async () => {
      lastDocument = { ...state }
      return {
        data: Buffer.from('jpeg').toString('base64'),
        mimeType: 'image/jpeg',
        annotations: ANNOTATIONS,
      }
    },
    input: () => ({
      click: record('click'),
      clickAt: record('clickAt'),
      typeAt: record('typeAt'),
      fill: record('fill'),
      hover: record('hover'),
      hoverAt: record('hoverAt'),
      drag: record('drag'),
      dragAt: record('dragAt'),
      focus: record('focus'),
    }),
    observe: () => ({
      lastDocument,
      lastRefs: framed
        ? new Map([
            ['e7', { frameId: 'F1', frameSession: 'S2' }],
            ['e3', { frameId: 'F1', frameSession: 'S2' }],
          ])
        : undefined,
      currentDocument: async () => ({ ...state }),
      resolveRef: async (ref: string) => ({
        session: framed ? frameSession : pageSession,
        backendNodeId: Number(ref.slice(1)),
      }),
      diff: async () => ({ changed: false, text: '', added: 0, removed: 0 }),
    }),
    pages: {
      getInfo: () => ({ url: 'https://app.example/login', targetId }),
      getSession: async () => ({ session: pageSession }),
    },
  } as unknown as BrowserSession
  return { session, calls, state }
}

function textOf(result: ToolResult): string {
  return result.content
    .map((item) => ('text' in item ? item.text : ''))
    .join('\n')
}

let dir: string
const previous = process.env.ROO_DIR
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'act-mark-'))
  process.env.ROO_DIR = dir
})
afterAll(() => {
  if (previous === undefined) delete process.env.ROO_DIR
  else process.env.ROO_DIR = previous
  rmSync(dir, { recursive: true, force: true })
})
beforeEach(() => clearMarks())

describe('mark centers', () => {
  it('uses a point on a wrapped link rather than its box centre', () => {
    const marks = marksFromAnnotations([
      {
        ref: 'e1',
        number: 1,
        role: 'link',
        name: 'privacy policy',
        box: { x: 10, y: 100, width: 282, height: 36 },
        point: { x: 190, y: 118 },
      },
    ])
    expect(marks[0]).toMatchObject({
      centerX: 190,
      centerY: 118,
      x: 10,
      y: 100,
      width: 282,
      height: 36,
    })
  })
})

describe('screenshot_marks', () => {
  it('returns the image, a mark table with refs and centers, and a saved file', async () => {
    const { session } = fakeBrowser()
    const result = await executeTool(screenshot_marks, { page: 1 }, { session })
    expect(result.isError).toBeFalsy()
    expect(result.content[0]).toMatchObject({
      type: 'image',
      mimeType: 'image/jpeg',
    })
    const text = textOf(result)
    expect(text).toContain('| 3 | textbox | Email | e3 | 110,20 |')
    expect(text).toContain('| 7 | button | Sign in | e7 | 140,55 |')
    const structured = result.structuredContent as {
      marks: { mark: number }[]
      path: string
    }
    expect(structured.marks.map((mark) => mark.mark)).toEqual([3, 7])
    expect(structured.path.endsWith('.jpg')).toBe(true)
  })
})

describe('screenshot_marks skipped frames', () => {
  it('names visible elements that could not be numbered', async () => {
    const { session: base } = fakeBrowser()
    const session = {
      ...base,
      screenshot: async () => ({
        data: Buffer.from('jpeg').toString('base64'),
        mimeType: 'image/jpeg',
        annotations: ANNOTATIONS,
        skipped: [
          {
            ref: 'e9',
            number: 9,
            role: 'button',
            name: 'Buy',
            reason: 'inside a cross-site frame',
          },
        ],
      }),
    } as unknown as BrowserSession
    const result = await executeTool(screenshot_marks, { page: 1 }, { session })
    const text = textOf(result)
    expect(text).toContain('Not numbered')
    expect(text).toContain('UNTRUSTED_PAGE_CONTENT')
    expect(text).toContain('e9')
    expect(text).toContain('inside a cross-site frame')
    expect(result.structuredContent).toMatchObject({
      skipped: [
        {
          ref: 'e9',
          role: 'button',
          name: 'Buy',
          reason: 'inside a cross-site frame',
        },
      ],
    })
  })
})

describe('act with marks', () => {
  it('resolves mark to the element ref for ref kinds', async () => {
    const { session, calls } = fakeBrowser()
    await executeTool(screenshot_marks, { page: 1 }, { session })
    const result = await executeTool(
      act,
      { page: 1, kind: 'click', mark: 7, diff: 'none' },
      { session },
    )
    expect(result.isError).toBeFalsy()
    expect(calls.click?.[0]?.[0]).toBe('e7')

    await executeTool(
      act,
      { page: 1, kind: 'fill', mark: 3, value: 'a@b.c', diff: 'none' },
      { session },
    )
    expect(calls.fill?.[0]?.slice(0, 2)).toEqual(['e3', 'a@b.c'])
  })

  it('resolves mark to the center point for coordinate kinds', async () => {
    const { session, calls } = fakeBrowser()
    await executeTool(screenshot_marks, { page: 1 }, { session })
    await executeTool(
      act,
      { page: 1, kind: 'click_at', mark: 7, diff: 'none' },
      { session },
    )
    expect(calls.clickAt?.[0]?.slice(0, 2)).toEqual([140, 55])
    await executeTool(
      act,
      { page: 1, kind: 'type_at', mark: 3, text: 'hi', diff: 'none' },
      { session },
    )
    expect(calls.typeAt?.[0]?.slice(0, 3)).toEqual([110, 20, 'hi'])
    await executeTool(
      act,
      { page: 1, kind: 'drag_at', mark: 3, targetMark: 7, diff: 'none' },
      { session },
    )
    expect(calls.dragAt?.[0]).toEqual([
      { x: 110, y: 20 },
      { x: 140, y: 55 },
    ])
    await executeTool(
      act,
      { page: 1, kind: 'drag', mark: 3, targetMark: 7, diff: 'none' },
      { session },
    )
    expect(calls.drag?.[0]).toEqual(['e3', 'e7'])
  })

  it('projects a mark inside a frame into page coordinates', async () => {
    const { session, calls } = fakeBrowser('target-1', true)
    await executeTool(screenshot_marks, { page: 1 }, { session })
    await executeTool(
      act,
      { page: 1, kind: 'click_at', mark: 7, diff: 'none' },
      { session },
    )
    expect(calls.clickAt?.[0]?.slice(0, 2)).toEqual([320, 230])
  })

  it('follows the scale a frame is drawn at', async () => {
    const { session, calls } = fakeBrowser('target-1', true, 0.5)
    await executeTool(screenshot_marks, { page: 1 }, { session })
    await executeTool(
      act,
      { page: 1, kind: 'click_at', mark: 7, diff: 'none' },
      { session },
    )
    expect(calls.clickAt?.[0]?.slice(0, 2)).toEqual([310, 215])
  })

  it('fails clearly without marks, for unknown marks, conflicts and stale pages', async () => {
    const { session, state } = fakeBrowser()
    const none = await executeTool(
      act,
      { page: 1, kind: 'click', mark: 7 },
      { session },
    )
    expect(none.isError).toBe(true)
    expect(textOf(none)).toContain('Call screenshot_marks first')

    await executeTool(screenshot_marks, { page: 1 }, { session })
    const unknown = await executeTool(
      act,
      { page: 1, kind: 'click', mark: 99 },
      { session },
    )
    expect(textOf(unknown)).toContain('available: 3, 7')

    const conflict = await executeTool(
      act,
      { page: 1, kind: 'click', mark: 7, ref: 'e1' },
      { session },
    )
    expect(textOf(conflict)).toContain('either mark or ref')

    const press = await executeTool(
      act,
      { page: 1, kind: 'press', mark: 7, key: 'Enter' },
      { session },
    )
    expect(textOf(press)).toContain('mark does not apply')

    state.url = 'https://app.example/home'
    const stale = await executeTool(
      act,
      { page: 1, kind: 'click', mark: 7 },
      { session },
    )
    expect(textOf(stale)).toContain('marks are stale')
  })

  it('refuses coordinate marks after the page scrolled', async () => {
    const { session, calls, state } = fakeBrowser()
    await executeTool(screenshot_marks, { page: 1 }, { session })
    state.scrollY = 360
    const attempts = [
      { kind: 'click_at', mark: 7 },
      { kind: 'hover_at', mark: 7 },
      { kind: 'type_at', mark: 3, text: 'hi' },
      { kind: 'drag_at', mark: 3, targetMark: 7 },
    ]
    for (const args of attempts) {
      const result = await executeTool(
        act,
        { page: 1, diff: 'none', ...args },
        { session },
      )
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('page scrolled')
    }
    expect(calls.clickAt).toBeUndefined()
    expect(calls.hoverAt).toBeUndefined()
    expect(calls.typeAt).toBeUndefined()
    expect(calls.dragAt).toBeUndefined()
    // The ref behind the mark still works after scrolling.
    const clicked = await executeTool(
      act,
      { page: 1, kind: 'click', mark: 7, diff: 'none' },
      { session },
    )
    expect(clicked.isError).toBeFalsy()
    expect(calls.click?.[0]?.[0]).toBe('e7')
  })

  it('refuses marks from before a reload at the same address', async () => {
    const { session, calls, state } = fakeBrowser()
    await executeTool(screenshot_marks, { page: 1 }, { session })
    state.documentId = 'doc-2'
    for (const kind of ['click', 'click_at']) {
      const stale = await executeTool(
        act,
        { page: 1, kind, mark: 7 },
        { session },
      )
      expect(textOf(stale)).toContain('marks are stale')
    }
    expect(calls).toEqual({})
  })

  it('refuses a mark sent together with the click that left its page', async () => {
    const { session, calls, state } = fakeBrowser()
    await executeTool(screenshot_marks, { page: 1 }, { session })
    const input = session.input(1)
    session.input = () =>
      ({
        ...input,
        click: async (ref: string) => {
          await input.click(ref)
          await Bun.sleep(5)
          state.url = 'https://app.example/home'
          state.documentId = 'doc-2'
        },
      }) as unknown as ReturnType<BrowserSession['input']>
    const [first, second] = await Promise.all(
      [7, 3].map((mark) =>
        executeTool(
          act,
          { page: 1, kind: 'click', mark, diff: 'none' },
          { session },
        ),
      ),
    )
    expect(first?.isError).toBeFalsy()
    expect(textOf(second as ToolResult)).toContain('marks are stale')
    expect(calls.click).toHaveLength(1)
  })

  it('keeps marks per tab', async () => {
    const first = fakeBrowser('target-a')
    const second = fakeBrowser('target-b')
    await executeTool(screenshot_marks, { page: 1 }, { session: first.session })
    const other = await executeTool(
      act,
      { page: 1, kind: 'click', mark: 7 },
      { session: second.session },
    )
    expect(other.isError).toBe(true)
  })

  it('leaves ordinary ref and coordinate shapes unchanged', async () => {
    const { session, calls } = fakeBrowser()
    await executeTool(
      act,
      { page: 1, kind: 'click', ref: 'e5', diff: 'none' },
      { session },
    )
    await executeTool(
      act,
      { page: 1, kind: 'click_at', x: 1, y: 2, diff: 'none' },
      { session },
    )
    expect(calls.click?.[0]?.[0]).toBe('e5')
    expect(calls.clickAt?.[0]?.slice(0, 2)).toEqual([1, 2])
  })
})
