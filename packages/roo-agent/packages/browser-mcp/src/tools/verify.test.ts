import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { AXNode } from '@roo/browser-core/core/snapshot/ax-types'
import { executeTool } from './framework'
import {
  compareCount,
  compareString,
  findText,
  judgeElements,
  matchAxNodes,
  verify,
  verifyPage,
} from './verify'

const AX: AXNode[] = [
  { nodeId: '1', role: { type: 'role', value: 'RootWebArea' } },
  {
    nodeId: '2',
    role: { type: 'role', value: 'button' },
    name: { type: 'computedString', value: 'Place order' },
    backendDOMNodeId: 20,
  },
  {
    nodeId: '3',
    role: { type: 'role', value: 'StaticText' },
    name: { type: 'computedString', value: 'Order confirmed' },
    backendDOMNodeId: 30,
  },
  {
    nodeId: '4',
    role: { type: 'role', value: 'textbox' },
    name: { type: 'computedString', value: 'Email' },
    backendDOMNodeId: 40,
  },
  {
    nodeId: '5',
    ignored: true,
    role: { type: 'role', value: 'button' },
    name: { type: 'computedString', value: 'Hidden' },
    backendDOMNodeId: 50,
  },
]

describe('verify helpers', () => {
  it('compares strings by equals, contains and pattern', () => {
    expect(
      compareString('Checkout - Shop', { contains: 'checkout' }).passed,
    ).toBe(true)
    expect(
      compareString('Checkout - Shop', { contains: 'checkout', exact: true })
        .passed,
    ).toBe(false)
    expect(compareString(' a  b ', { equals: 'A B' }).passed).toBe(true)
    expect(
      compareString('https://x.test/orders/42', { pattern: '/orders/\\d+$' })
        .passed,
    ).toBe(true)
    expect(compareString('x', {}).evidence).toContain('invalid check')
    expect(compareString('x', { pattern: '(' }).passed).toBe(false)
    expect(
      compareString('abc', { equals: 'abc', contains: 'zzz' }).passed,
    ).toBe(false)
    expect(
      compareString('https://bank.test/cart', {
        contains: '/cart',
        pattern: '^https://shop',
      }).passed,
    ).toBe(false)
    expect(
      compareString('https://shop.test/cart', {
        contains: '/cart',
        pattern: '^https://shop',
      }).passed,
    ).toBe(true)
  })

  it('compares counts', () => {
    expect(compareCount(3, { count: 3 }).passed).toBe(true)
    expect(compareCount(3, { min: 4 }).evidence).toContain('at least 4')
    expect(compareCount(3, { max: 2 }).passed).toBe(false)
    expect(compareCount(3, {}).passed).toBe(false)
  })

  it('matches AX nodes by role and name, skipping ignored nodes', () => {
    expect(matchAxNodes(AX, { role: 'BUTTON' }).map((n) => n.nodeId)).toEqual([
      '2',
    ])
    expect(matchAxNodes(AX, { name: 'order' }).map((n) => n.nodeId)).toEqual([
      '2',
    ])
    expect(
      matchAxNodes(AX, { name: 'order', includeText: true }).map(
        (n) => n.nodeId,
      ),
    ).toEqual(['2', '3'])
    expect(matchAxNodes(AX, { name: 'Place', exact: true })).toEqual([])
  })

  it('judges element checks', () => {
    const visible = { label: 'button "Pay"', visible: true }
    const hidden = { label: 'button "Pay"', visible: false }
    expect(
      judgeElements({ type: 'element_visible' }, [hidden, visible]).passed,
    ).toBe(true)
    expect(judgeElements({ type: 'element_absent' }, [hidden]).passed).toBe(
      true,
    )
    expect(
      judgeElements({ type: 'count', min: 2 }, [hidden, visible]).passed,
    ).toBe(false)
    expect(
      judgeElements({ type: 'count', min: 2, includeHidden: true }, [
        hidden,
        visible,
      ]).passed,
    ).toBe(true)
    expect(
      judgeElements({ type: 'value', equals: 'Germany' }, [
        {
          label: 'select',
          visible: true,
          value: 'de',
          displayValue: 'Germany',
        },
      ]).passed,
    ).toBe(true)
  })

  it('finds text with an excerpt', () => {
    expect(findText('Hello\n  World', 'hello world', false)).toBe('Hello World')
    expect(findText('Hello', 'hello', true)).toBeUndefined()
  })
})

function fakeBrowser(
  options: { extraButtons?: number; selectorMatches?: number } = {},
): BrowserSession {
  const elements: Record<number, unknown> = {
    20: { visible: true, box: { x: 1, y: 2, width: 30, height: 10 } },
    30: { visible: true },
    40: { visible: true, value: 'a@b.c' },
  }
  const extraButtons = Array.from(
    { length: options.extraButtons ?? 0 },
    (_, index) => index,
  )
  for (const index of extraButtons) elements[1000 + index] = { visible: true }
  const selectorMatches = Array.from(
    { length: options.selectorMatches ?? 2 },
    () => ({ label: '<li>', visible: true }),
  )
  const axNodes = [
    ...AX,
    ...extraButtons.map((index) => ({
      nodeId: `extra-${index}`,
      role: { type: 'role', value: 'button' },
      name: { type: 'computedString', value: `Extra ${index}` },
      backendDOMNodeId: 1000 + index,
    })),
  ]
  const session = {
    Accessibility: { getFullAXTree: async () => ({ nodes: axNodes }) },
    DOM: {
      getDocument: async () => ({ root: { backendNodeId: 1 } }),
      resolveNode: async ({ backendNodeId }: { backendNodeId: number }) => ({
        object: { objectId: `obj-${backendNodeId}` },
      }),
    },
    Runtime: {
      evaluate: async ({ expression }: { expression: string }) => {
        if (expression === 'location.href')
          return { result: { value: 'https://shop.test/done' } }
        if (expression === 'document.title')
          return { result: { value: 'Thanks - Shop' } }
        if (expression.includes('querySelectorAll')) {
          const limit = Number(/,\s*(-?\d+)\)\s*$/.exec(expression)?.[1] ?? 0)
          return {
            result: {
              value:
                limit > 0 ? selectorMatches.slice(0, limit) : selectorMatches,
            },
          }
        }
        if (expression.includes('innerText'))
          return { result: { value: 'Order confirmed\nTotal $10' } }
        return { result: {} }
      },
      callFunctionOn: async ({ objectId }: { objectId: string }) => ({
        result: { value: elements[Number(objectId.slice(4))] },
      }),
      releaseObject: async () => ({}),
    },
  }
  return {
    pages: {
      getSession: async () => ({ session }),
      getInfo: () => ({ url: 'https://shop.test/done' }),
    },
  } as unknown as BrowserSession
}

describe('verifyPage', () => {
  it('passes a full set of checks with evidence', async () => {
    const report = await verifyPage(fakeBrowser(), 1, [
      { type: 'url', contains: '/done' },
      { type: 'title', pattern: '^thanks' },
      { type: 'text_visible', text: 'order confirmed' },
      { type: 'text_absent', text: 'Payment failed' },
      { type: 'element_visible', role: 'button', name: 'Place order' },
      { type: 'element_visible', text: 'Order confirmed' },
      { type: 'count', selector: 'li.item', count: 2 },
      { type: 'value', role: 'textbox', name: 'Email', equals: 'a@b.c' },
    ])
    expect(report.results.filter((r) => !r.passed)).toEqual([])
    expect(report.passed).toBe(true)
    expect(report.url).toBe('https://shop.test/done')
    expect(report.results[4]?.evidence).toContain('(1,2 30x10)')
  })

  it('counts every match, not only the first 50', async () => {
    const browser = fakeBrowser({ selectorMatches: 120, extraButtons: 119 })
    const report = await verifyPage(browser, 1, [
      { type: 'count', selector: 'li.item', count: 120 },
      { type: 'count', role: 'button', count: 120 },
      { type: 'count', selector: 'li.item', max: 60 },
      { type: 'count', role: 'button', max: 60 },
    ])
    expect(report.results.map((result) => result.passed)).toEqual([
      true,
      true,
      false,
      false,
    ])
    expect(report.results[2]?.evidence).toContain('count 120')
    expect(report.results[3]?.evidence).toContain('count 120')
  })

  it('fails with reasons', async () => {
    const report = await verifyPage(fakeBrowser(), 1, [
      { type: 'text_visible', text: 'Payment failed' },
      { type: 'element_absent', role: 'button', name: 'Place order' },
      { type: 'url' },
    ])
    expect(report.passed).toBe(false)
    expect(report.results.map((r) => r.passed)).toEqual([false, false, false])
    expect(report.results[2]?.evidence).toContain('needs equals')
  })
})

interface FakeDocument {
  text: string
  buttons: string[]
}

/** One renderer process: its document, and what each of its nodes reports. */
function fakeProcess(root: object, documents: Record<number, FakeDocument>) {
  const byFrame = (frameId?: string) => (frameId === 'inner' ? 200 : 100)
  return {
    Accessibility: {
      getFullAXTree: async ({ frameId }: { frameId?: string }) => {
        const id = byFrame(frameId)
        return {
          nodes: (documents[id]?.buttons ?? []).map((name, index) => ({
            nodeId: name,
            role: { type: 'role', value: 'button' },
            name: { type: 'computedString', value: name },
            backendDOMNodeId: id + index + 1,
          })),
        }
      },
    },
    DOM: {
      getDocument: async () => ({ root }),
      resolveNode: async ({ backendNodeId }: { backendNodeId: number }) => ({
        object: { objectId: String(backendNodeId) },
      }),
    },
    Runtime: {
      evaluate: async ({ expression }: { expression: string }) => ({
        result: {
          value: expression.includes('querySelectorAll')
            ? documents[100]?.buttons.map((label) => ({ label, visible: true }))
            : expression.includes('innerText')
              ? documents[100]?.text
              : 'https://shop.test/',
        },
      }),
      callFunctionOn: async (call: {
        objectId: string
        functionDeclaration: string
      }) => {
        const document = documents[Number(call.objectId)]
        if (call.functionDeclaration.includes('querySelectorAll')) {
          return {
            result: {
              value: document?.buttons.map((label) => ({
                label,
                visible: true,
              })),
            },
          }
        }
        if (document) return { result: { value: document.text } }
        const visible = call.objectId !== String(HIDDEN_FRAME)
        return {
          result: {
            value: { visible, box: { x: 1, y: 2, width: 3, height: 4 } },
          },
        }
      },
      releaseObject: async () => ({}),
    },
  }
}

const SHOWN_FRAME = 11
const HIDDEN_FRAME = 12
const SHOP = { text: 'Shop', buttons: ['Outer'] }
const PAYMENT = { text: 'Payment failed', buttons: ['Pay now'] }

/** A shop page whose payment form is in a frame. */
function pageWithFrame(options: {
  owner: number
  site: 'same' | 'other' | 'unreachable'
}): BrowserSession {
  const frame = {
    localName: 'iframe',
    backendNodeId: options.owner,
    frameId: 'inner',
    ...(options.site === 'same' && {
      contentDocument: { backendNodeId: 200 },
    }),
  }
  const session = fakeProcess(
    { backendNodeId: 100, children: [{ shadowRoots: [frame] }] },
    options.site === 'same' ? { 100: SHOP, 200: PAYMENT } : { 100: SHOP },
  )
  const own = fakeProcess({ backendNodeId: 100 }, { 100: PAYMENT })
  return {
    pages: {
      getSession: async () => ({ session }),
      getInfo: () => ({ url: 'https://shop.test/' }),
    },
    observe: () => ({
      ownFrameSession: () => (options.site === 'other' ? own : undefined),
    }),
  } as unknown as BrowserSession
}

describe('verifyPage with embedded frames', () => {
  for (const site of ['same', 'other'] as const) {
    it(`sees text and controls in a frame of the ${site} site`, async () => {
      const report = await verifyPage(
        pageWithFrame({ owner: SHOWN_FRAME, site }),
        1,
        [
          { type: 'text_absent', text: 'Payment failed' },
          { type: 'text_visible', text: 'Payment failed' },
          { type: 'element_absent', role: 'button', name: 'Pay now' },
          { type: 'element_visible', role: 'button', name: 'Pay now' },
          { type: 'count', role: 'button', count: 2 },
          { type: 'count', selector: 'button', count: 2 },
        ],
      )
      expect(report.results.map((result) => result.passed)).toEqual([
        false,
        true,
        false,
        true,
        true,
        true,
      ])
      expect(report.results[3]?.evidence).toBe(
        'visible: button "Pay now" in an embedded frame',
      )
    })
  }

  it('does not count what is in a hidden frame as visible', async () => {
    const report = await verifyPage(
      pageWithFrame({ owner: HIDDEN_FRAME, site: 'same' }),
      1,
      [
        { type: 'text_absent', text: 'Payment failed' },
        { type: 'element_absent', role: 'button', name: 'Pay now' },
        { type: 'count', selector: 'button', count: 1 },
      ],
    )
    expect(report.results.filter((result) => !result.passed)).toEqual([])
  })

  it('says when a frame could not be read', async () => {
    const report = await verifyPage(
      pageWithFrame({ owner: SHOWN_FRAME, site: 'unreachable' }),
      1,
      [
        { type: 'text_absent', text: 'Payment failed' },
        { type: 'element_absent', role: 'button', name: 'Pay now' },
      ],
    )
    for (const result of report.results) {
      expect(result.evidence).toContain(
        '1 embedded frame(s) on the page could not be read',
      )
    }
  })
})

describe('verify tool', () => {
  it('summarises pass/fail and wraps page evidence', async () => {
    const result = await executeTool(
      verify,
      {
        page: 1,
        checks: [
          { type: 'title', contains: 'Thanks' },
          { type: 'text_visible', text: 'nope' },
        ],
      },
      { session: fakeBrowser() },
    )
    expect(result.isError).toBeFalsy()
    const text = (result.content[0] as { text: string }).text
    expect(text).toStartWith('FAILED 1/2 checks')
    expect(text).toContain('UNTRUSTED_PAGE_CONTENT')
    expect(result.structuredContent).toMatchObject({ page: 1, passed: false })
  })

  it('rejects unknown check fields', async () => {
    const result = await executeTool(
      verify,
      { page: 1, checks: [{ type: 'url', contains: 'x', fuzzy: true }] },
      { session: fakeBrowser() },
    )
    expect(result.isError).toBe(true)
  })
})
