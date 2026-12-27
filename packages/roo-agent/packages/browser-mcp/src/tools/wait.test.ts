import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { executeTool } from './framework'
import { resolveTimeWaitMs, wait, waitExpression, waitTiming } from './wait'

// A for="time" pause touches no session; only executeTool's tail reads pages.
const timeCtx = {
  session: { pages: {} } as unknown as BrowserSession,
}

function textOf(result: { content?: unknown } | undefined): string {
  if (!Array.isArray(result?.content)) return ''
  return result.content
    .filter(
      (item): item is { type: 'text'; text: string } =>
        typeof item === 'object' &&
        item !== null &&
        'type' in item &&
        (item as { type: unknown }).type === 'text' &&
        'text' in item &&
        typeof (item as { text: unknown }).text === 'string',
    )
    .map((item) => item.text)
    .join('\n')
}

describe('resolveTimeWaitMs (#2701)', () => {
  it('honors a long-but-valid value the old 30s clamp would have dropped', () => {
    // 75000ms is the reporter's case; it must be honored, not silently clamped to 30000.
    expect(resolveTimeWaitMs('75000')).toEqual({ waitMs: 75000 })
  })

  it('lets an explicit timeout cap the pause from above', () => {
    // The old semantics (timeout bounds a time pause) are preserved, just no
    // longer forced down to the 30s page-work cap.
    expect(resolveTimeWaitMs('75000', 40)).toEqual({ waitMs: 40 })
    // A timeout above the value does not stretch it.
    expect(resolveTimeWaitMs('5', 999)).toEqual({ waitMs: 5 })
    // A timeout above the value leaves a long-but-valid pause honored.
    expect(resolveTimeWaitMs('75000', 500000)).toEqual({ waitMs: 75000 })
  })

  it('honors a pause past the old 90s ceiling (no time limit on waits)', () => {
    expect(resolveTimeWaitMs('600000')).toEqual({ waitMs: 600000 })
  })

  it('defaults a missing value to the default pause', () => {
    expect(resolveTimeWaitMs(undefined)).toEqual({ waitMs: 2000 })
  })
})

describe('wait for="time"', () => {
  it('waits and reports the elapsed ms for a small value', async () => {
    const result = await executeTool(
      wait,
      { page: 0, for: 'time', value: 5 },
      timeCtx,
    )
    expect(result.isError).toBeFalsy()
    expect(result.structuredContent).toMatchObject({
      matched: true,
      waitedMs: 5,
    })
    expect(textOf(result)).toContain('waited 5ms')
  })

  it('ends a long pause on Stop instead of a time limit', async () => {
    const controller = new AbortController()
    const pending = executeTool(
      wait,
      { page: 0, for: 'time', value: 600000 },
      { ...timeCtx, signal: controller.signal },
    )
    controller.abort()
    await expect(pending).rejects.toThrow()
  })
})

describe('wait for="text"', () => {
  function pageCtx(matchOnCall: number) {
    let calls = 0
    const session = {
      Runtime: {
        evaluate: async () => {
          calls++
          return { result: { value: calls >= matchOnCall } }
        },
      },
    }
    return {
      session: {
        pages: { getSession: async () => ({ session }) },
      } as unknown as BrowserSession,
    }
  }

  it('keeps polling with no timeout until the text appears', async () => {
    const result = await executeTool(
      wait,
      { page: 1, for: 'text', value: 'Order placed' },
      pageCtx(3),
    )
    expect(result.structuredContent).toMatchObject({ matched: true })
  })

  it('ends only at a timeout the caller set', async () => {
    const result = await executeTool(
      wait,
      { page: 1, for: 'text', value: 'never', timeout: 1 },
      pageCtx(Number.POSITIVE_INFINITY),
    )
    expect(result.structuredContent).toMatchObject({ matched: false })
    expect(textOf(result)).toContain('timeout you set')
  })
})

describe('wait under a client call budget', () => {
  it('hands back a long pause with the remaining time to continue', async () => {
    const result = await executeTool(
      wait,
      { page: 0, for: 'time', value: 60_000 },
      { ...timeCtx, callBudgetMs: 20 },
    )
    expect(result.isError).toBeFalsy()
    const structured = result.structuredContent as {
      stillWaiting: boolean
      waitedMs: number
      next: { for: string; value: number }
    }
    expect(structured.stillWaiting).toBe(true)
    // The budget clock starts with the call, so a millisecond may pass first.
    expect(structured.waitedMs).toBeGreaterThanOrEqual(15)
    expect(structured.waitedMs).toBeLessThanOrEqual(20)
    expect(structured.next).toEqual({
      page: 0,
      for: 'time',
      value: 60_000 - structured.waitedMs,
    } as never)
    expect(textOf(result)).toContain('Call wait again')
  })

  it('finishes a pause that fits in the budget as usual', async () => {
    const result = await executeTool(
      wait,
      { page: 0, for: 'time', value: 5 },
      { ...timeCtx, callBudgetMs: 10_000 },
    )
    expect(result.structuredContent).toMatchObject({
      matched: true,
      waitedMs: 5,
    })
  })

  it('hands back an unmatched text wait with arguments to keep waiting', async () => {
    const session = {
      Runtime: { evaluate: async () => ({ result: { value: false } }) },
    }
    const result = await executeTool(
      wait,
      { page: 1, for: 'text', value: 'Order placed' },
      {
        session: {
          pages: { getSession: async () => ({ session }) },
        } as unknown as BrowserSession,
        callBudgetMs: 30,
      },
    )
    expect(result.isError).toBeFalsy()
    expect(result.structuredContent).toMatchObject({
      matched: false,
      stillWaiting: true,
      next: { page: 1, for: 'text', value: 'Order placed' },
    })
    expect(textOf(result)).toContain('still waiting')
  })
})

describe('wait checks in with the agent (no client budget)', () => {
  it('hands an unmatched text wait back instead of holding the task', async () => {
    const session = {
      Runtime: { evaluate: async () => ({ result: { value: false } }) },
    }
    const saved = waitTiming.checkInMs
    waitTiming.checkInMs = 40
    try {
      const result = await executeTool(
        wait,
        { page: 1, for: 'text', value: 'Behavior of Gases' },
        {
          session: {
            pages: { getSession: async () => ({ session }) },
          } as unknown as BrowserSession,
        },
      )
      expect(result.isError).toBeFalsy()
      expect(result.structuredContent).toMatchObject({
        matched: false,
        stillWaiting: true,
        next: { page: 1, for: 'text', value: 'Behavior of Gases' },
      })
      expect(textOf(result)).toContain('check the page')
    } finally {
      waitTiming.checkInMs = saved
    }
  })

  it('returns when the page opens a dialog instead of polling a frozen page', async () => {
    const listeners: Array<(d: unknown) => void> = []
    const tracker = {
      supported: true,
      pendingDialog: () => undefined,
      onDialog: (_page: number, listener: (d: unknown) => void) => {
        listeners.push(listener)
        return () => {}
      },
    }
    const session = {
      Runtime: {
        evaluate: () => {
          for (const l of listeners)
            l({ pageId: 1, type: 'confirm', message: 'Submit?', url: 'x' })
          return new Promise(() => {})
        },
      },
    }
    const result = await executeTool(
      wait,
      { page: 1, for: 'text', value: 'Saved' },
      {
        session: {
          pages: { getSession: async () => ({ session }) },
          pageUi: tracker,
        } as unknown as BrowserSession,
      },
    )
    expect(result.structuredContent).toMatchObject({
      matched: false,
      dialogOpen: true,
    })
  })
})

describe('waitExpression', () => {
  it('looks inside same-origin frames', () => {
    const inner = {
      body: { innerText: 'Exp 9: Behavior of Gases' },
      querySelectorAll: () => [],
    }
    const outer = {
      body: { innerText: 'Course page' },
      querySelectorAll: () => [{ contentDocument: inner }],
      querySelector: () => null,
    }
    const run = new Function(
      'document',
      `return ${waitExpression('text', 'Behavior of Gases')}`,
    )
    expect(run(outer)).toBe(true)
    expect(
      new Function('document', `return ${waitExpression('text', 'Nope')}`)(
        outer,
      ),
    ).toBe(false)
  })

  it('looks inside open shadow roots for text and selectors', () => {
    const button = {
      nodeType: 1,
      tagName: 'BUTTON',
      id: 'shadow-btn',
      childNodes: [{ nodeType: 3, nodeValue: 'Shadow button' }],
    }
    const heading = {
      nodeType: 1,
      tagName: 'H2',
      childNodes: [{ nodeType: 3, nodeValue: 'Shadow heading' }],
    }
    const paragraph = {
      nodeType: 1,
      tagName: 'P',
      childNodes: [{ nodeType: 3, nodeValue: 'shadow para words' }],
    }
    const style = {
      nodeType: 1,
      tagName: 'STYLE',
      childNodes: [{ nodeType: 3, nodeValue: '.x { color: red }' }],
    }
    const shadowRoot = {
      nodeType: 11,
      querySelector: (selector: string) =>
        selector === '#shadow-btn' ? button : null,
      querySelectorAll: () => [button],
      childNodes: [style, heading, paragraph, button],
    }
    const host = { nodeType: 1, tagName: 'X-CARD', shadowRoot }
    const doc = {
      body: { innerText: 'Light text' },
      createDocumentFragment: () => ({ querySelector: () => null }),
      querySelector: () => null,
      querySelectorAll: (selector: string) => (selector === '*' ? [host] : []),
    }
    const run = (kind: 'text' | 'selector', value: string) =>
      new Function('document', `return ${waitExpression(kind, value)}`)(doc)
    expect(run('text', 'Shadow heading')).toBe(true)
    expect(run('text', 'shadow para words')).toBe(true)
    expect(run('text', 'Shadow button')).toBe(true)
    expect(run('text', 'Light text')).toBe(true)
    expect(run('text', 'Shadow headingshadow para words')).toBe(false)
    expect(run('text', 'color')).toBe(false)
    expect(run('text', 'Nope')).toBe(false)
    expect(run('selector', '#shadow-btn')).toBe(true)
    expect(run('selector', '#missing')).toBe(false)
  })

  it('takes another case for whole words only', () => {
    const shows = (innerText: string, value: string) =>
      new Function('document', `return ${waitExpression('text', value)}`)({
        body: { innerText },
        querySelectorAll: () => [],
      })
    for (const [page, value] of [
      ['Invoice 12: Unpaid', 'Paid'],
      ['Status: Disconnected', 'Connected'],
      ['ORDER 123', 'Order 12'],
      ['НЕОПЛАЧЕНО', 'Оплачено'],
      ['CAFE\u0301S', 'cafe'],
      ['UNPAID!', 'Paid!'],
    ] as const) {
      expect(shows(page, value), `${value} in ${page}`).toBe(false)
    }
    for (const [page, value] of [
      ['Invoice 12: PAID', 'Paid'],
      ['Unpaid, now PAID.', 'Paid'],
      // The same case is found inside a word, as a substring.
      ['Unpaid', 'paid'],
      ['Order 123', 'Order 12'],
      ['СТАТУС: ОПЛАЧЕНО', 'Оплачено'],
      ['状態OK中', 'ok'],
      ['お支払い完了しました', '完了'],
      ['TOTALS: $20 (USD)5', 'totals: $20 (usd)'],
      ['A+ GRADE*2', '+ Grade*'],
      ['C:\\TEMP [X]', 'c:\\temp [x]'],
    ] as const) {
      expect(shows(page, value), `${value} in ${page}`).toBe(true)
    }
  })

  it('matches capitals, non-breaking spaces and line breaks', () => {
    const doc = {
      body: {
        innerText:
          'ORDER CONFIRMED\nTotal:\u00a0$20\nPrice\u00a0now 30\ntwo lines\nheading',
      },
      createDocumentFragment: () => ({ querySelector: () => null }),
      querySelector: () => null,
      querySelectorAll: () => [],
    }
    const run = (value: string) =>
      new Function('document', `return ${waitExpression('text', value)}`)(doc)
    for (const text of [
      'Order confirmed',
      'Total: $20',
      'Price now 30',
      'two lines heading',
    ]) {
      expect(run(text), text).toBe(true)
    }
    expect(run('missing words')).toBe(false)
  })

  it('does not match hidden text in or behind a shadow root', () => {
    const hidden = {
      nodeType: 1,
      tagName: 'P',
      checkVisibility: () => false,
      childNodes: [{ nodeType: 3, nodeValue: 'Secret hidden words' }],
    }
    const shown = {
      nodeType: 1,
      tagName: 'P',
      checkVisibility: () => true,
      childNodes: [{ nodeType: 3, nodeValue: 'Shown words' }],
    }
    const shadowRoot = {
      nodeType: 11,
      querySelector: () => null,
      querySelectorAll: () => [hidden, shown],
      childNodes: [hidden, shown],
    }
    const hiddenHost = {
      nodeType: 1,
      tagName: 'X-HIDDEN',
      checkVisibility: () => false,
      shadowRoot: {
        nodeType: 11,
        querySelector: () => null,
        querySelectorAll: () => [],
        childNodes: [{ nodeType: 3, nodeValue: 'Host hidden words' }],
      },
    }
    const host = {
      nodeType: 1,
      tagName: 'X-CARD',
      checkVisibility: () => true,
      shadowRoot,
    }
    const doc = {
      body: { innerText: 'Light text' },
      createDocumentFragment: () => ({ querySelector: () => null }),
      querySelector: () => null,
      querySelectorAll: (selector: string) =>
        selector === '*' ? [host, hiddenHost] : [],
    }
    const run = (value: string) =>
      new Function('document', `return ${waitExpression('text', value)}`)(doc)
    expect(run('Shown words')).toBe(true)
    expect(run('Secret hidden words')).toBe(false)
    expect(run('Host hidden words')).toBe(false)
  })

  it('does not match text across separate blocks', () => {
    const first = {
      nodeType: 1,
      tagName: 'P',
      childNodes: [{ nodeType: 3, nodeValue: 'alpha' }],
    }
    const second = {
      nodeType: 1,
      tagName: 'P',
      childNodes: [{ nodeType: 3, nodeValue: 'beta' }],
    }
    const shadowRoot = {
      nodeType: 11,
      querySelector: () => null,
      querySelectorAll: () => [first, second],
      childNodes: [first, second],
    }
    const host = { nodeType: 1, tagName: 'X-CARD', shadowRoot }
    const doc = {
      body: { innerText: 'Light text' },
      createDocumentFragment: () => ({ querySelector: () => null }),
      querySelector: () => null,
      querySelectorAll: (selector: string) => (selector === '*' ? [host] : []),
    }
    const run = (value: string) =>
      new Function('document', `return ${waitExpression('text', value)}`)(doc)
    expect(run('alphabeta')).toBe(false)
    expect(run('alpha')).toBe(true)
  })

  it('walks a large page without materializing every element', () => {
    let styleChecks = 0
    const plain = Array.from({ length: 5000 }, () => ({
      nodeType: 1,
      tagName: 'DIV',
      get checkVisibility() {
        styleChecks++
        return () => true
      },
    }))
    const doc = {
      body: { innerText: 'Light text' },
      createDocumentFragment: () => ({ querySelector: () => null }),
      querySelector: () => null,
      createTreeWalker: () => {
        let index = 0
        return {
          nextNode: () => plain[index++] ?? null,
        }
      },
      querySelectorAll: (selector: string) => {
        if (selector === '*') throw new Error('materialized all elements')
        return []
      },
    }
    const run = (kind: 'text' | 'selector', value: string) =>
      new Function('document', `return ${waitExpression(kind, value)}`)(doc)
    expect(run('text', 'Missing')).toBe(false)
    expect(run('selector', '#missing')).toBe(false)
    expect(styleChecks).toBe(0)
  })
})

describe('wait for a selector', () => {
  it('says a selector is invalid instead of waiting for it', async () => {
    // The browser throws on a selector it cannot parse, in a frame too.
    const document = {
      createDocumentFragment: () => ({
        querySelector: () => {
          throw new Error('not a valid selector')
        },
      }),
      querySelector: () => {
        throw new Error('not a valid selector')
      },
      querySelectorAll: () => [],
    }
    const page = {
      Runtime: {
        evaluate: async ({ expression }: { expression: string }) => ({
          result: {
            value: new Function('document', `return ${expression}`)(document),
          },
        }),
      },
    }
    const session = {
      pages: { getSession: async () => ({ session: page }) },
    } as unknown as BrowserSession
    const result = await executeTool(
      wait,
      { page: 1, for: 'selector', value: '#[', timeout: 300 },
      { session },
    )
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('not a valid CSS selector')
  })
})
