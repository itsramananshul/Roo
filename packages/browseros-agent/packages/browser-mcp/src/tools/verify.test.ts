import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@browseros/browser-core/core/session'
import type { AXNode } from '@browseros/browser-core/core/snapshot/ax-types'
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

function fakeBrowser(): BrowserSession {
  const elements: Record<number, unknown> = {
    20: { visible: true, box: { x: 1, y: 2, width: 30, height: 10 } },
    30: { visible: true },
    40: { visible: true, value: 'a@b.c' },
  }
  const session = {
    Accessibility: { getFullAXTree: async () => ({ nodes: AX }) },
    DOM: {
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
        if (expression.includes('querySelectorAll'))
          return {
            result: {
              value: [
                { label: '<li>', visible: true },
                { label: '<li>', visible: true },
              ],
            },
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
