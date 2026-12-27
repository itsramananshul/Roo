import { describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { TOOL_LIMITS } from '@roo/shared/constants/limits'
import { parseHTML } from 'linkedom'
import { executeTool } from './framework'
import { grep } from './grep'

function sessionWithSnapshot(text: string): BrowserSession {
  return {
    observe: () => ({ snapshot: async () => ({ text }) }),
    pages: { getInfo: () => ({ url: 'https://example.com' }) },
  } as unknown as BrowserSession
}

function sessionWithDocument(
  html: string,
  setup?: (document: Document) => void,
): BrowserSession {
  const { document } = parseHTML(html)
  setup?.(document as unknown as Document)
  const getComputedStyle = () => ({ display: 'block', visibility: 'visible' })
  return {
    observe: () => ({
      snapshot: async () => ({ text: 'button "Save" [ref=e1]' }),
    }),
    pages: {
      getInfo: () => ({ url: 'https://example.com' }),
      getSession: async () => ({
        session: {
          Runtime: {
            evaluate: async ({ expression }: { expression: string }) => ({
              result: {
                value: new Function(
                  'document',
                  'window',
                  'getComputedStyle',
                  `return ${expression}`,
                )(
                  document,
                  { innerWidth: 1000, innerHeight: 800 },
                  getComputedStyle,
                ),
              },
            }),
          },
        },
      }),
    },
  } as unknown as BrowserSession
}

function textOf(result: { content?: unknown } | undefined): string {
  if (!Array.isArray(result?.content)) return ''
  return result.content
    .filter(
      (item): item is { type: 'text'; text: string } =>
        typeof item === 'object' &&
        item !== null &&
        'type' in item &&
        item.type === 'text' &&
        'text' in item &&
        typeof item.text === 'string',
    )
    .map((item) => item.text)
    .join('\n')
}

async function withRooDir<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env.ROO_DIR
  const rooDir = mkdtempSync(join(tmpdir(), 'grep-test-'))
  process.env.ROO_DIR = rooDir
  try {
    return await run()
  } finally {
    restoreRooDir(previous)
    rmSync(rooDir, { recursive: true, force: true })
  }
}

async function withOutputWriteFailure<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env.ROO_DIR
  const rooDir = mkdtempSync(join(tmpdir(), 'grep-fail-'))
  const filePath = join(rooDir, 'not-a-directory')
  writeFileSync(filePath, 'x')
  process.env.ROO_DIR = filePath
  try {
    return await run()
  } finally {
    restoreRooDir(previous)
    rmSync(rooDir, { recursive: true, force: true })
  }
}

function restoreRooDir(previous: string | undefined): void {
  if (previous === undefined) {
    delete process.env.ROO_DIR
  } else {
    process.env.ROO_DIR = previous
  }
}

describe('grep tool', () => {
  it('returns small matches in bounded structured output', async () => {
    const result = await executeTool(
      grep,
      { page: 4, pattern: 'save', over: 'ax' },
      {
        session: sessionWithSnapshot(
          'button "Save" [ref=e1]\nlink "Home"\nbutton "Save draft" [ref=e2]',
        ),
      },
    )

    expect(result.isError).toBeFalsy()
    expect(result.structuredContent).toEqual({
      page: 4,
      over: 'ax',
      count: 2,
      matches: ['button "Save" [ref=e1]', 'button "Save draft" [ref=e2]'],
    })
    expect(textOf(result)).toContain('button "Save" [ref=e1]')
  })

  it('finds a rendered snapshot name that contains quotes or backslashes', async () => {
    const quoted = '- button "Delete \\"Budget 2026\\"" [ref=e1]'
    const path = '- link "C:\\\\Users\\\\ada" [ref=e2]'
    const snapshot = sessionWithSnapshot(`${quoted}\n${path}`)
    const byQuote = await executeTool(
      grep,
      { page: 4, pattern: 'Delete "Budget 2026"', over: 'ax' },
      { session: snapshot },
    )
    expect(textOf(byQuote)).toContain(quoted)
    const byPath = await executeTool(
      grep,
      { page: 4, pattern: 'C:\\\\Users', over: 'ax' },
      { session: snapshot },
    )
    expect(textOf(byPath)).toContain(path)
  })

  it('reports zero matches with an empty matches array', async () => {
    const result = await executeTool(
      grep,
      { page: 4, pattern: 'checkout', over: 'ax' },
      { session: sessionWithSnapshot('link "Home"\nlink "About"') },
    )

    expect(result.isError).toBeFalsy()
    expect(result.structuredContent).toEqual({
      page: 4,
      over: 'ax',
      count: 0,
      matches: [],
    })
  })

  it('preserves refs while clamping matches and spills the full line', async () => {
    await withRooDir(async () => {
      const ref = '[ref=e123]'
      const line = `needle ${'x'.repeat(100_000)} ${ref}`
      const result = await executeTool(
        grep,
        { page: 4, pattern: 'needle', over: 'ax' },
        { session: sessionWithSnapshot(line) },
      )
      const data = result.structuredContent as
        | {
            page: number
            over: string
            count: number
            matches: string[]
            contentLength: number
            writtenToFile: boolean
            path: string
          }
        | undefined
      const text = textOf(result)
      const renderedLine = text.split('\n')[1] ?? ''

      expect(result.isError).toBeFalsy()
      expect(data).toMatchObject({
        page: 4,
        over: 'ax',
        count: 1,
        matches: [expect.stringMatching(/\.\.\. \[truncated\] \[ref=e123\]$/)],
        contentLength: line.length,
        writtenToFile: true,
      })
      const path = data?.path
      expect(typeof path).toBe('string')
      if (typeof path !== 'string') throw new Error('expected output path')
      expect(renderedLine.length).toBeLessThanOrEqual(
        TOOL_LIMITS.GREP_MATCH_LINE_MAX_CHARS,
      )
      expect(renderedLine).toContain('... [truncated]')
      expect(renderedLine).toEndWith(ref)
      expect(data?.matches).toEqual([renderedLine])
      expect(text).toContain(path)
      expect(readFileSync(path, 'utf8')).toContain(line)
    })
  })

  it('does not preserve ref-like suffixes that exceed the line budget', async () => {
    await withRooDir(async () => {
      const oversizedSuffix = ` [ref=e${'1'.repeat(1_000)}]`
      const line = `needle ${'x'.repeat(6_000)}${oversizedSuffix}`
      const result = await executeTool(
        grep,
        { page: 4, pattern: 'needle', over: 'ax' },
        { session: sessionWithSnapshot(line) },
      )
      const data = result.structuredContent as { matches: string[] } | undefined
      const renderedLine = data?.matches[0] ?? ''

      expect(result.isError).toBeFalsy()
      expect(renderedLine.length).toBeLessThanOrEqual(
        TOOL_LIMITS.GREP_MATCH_LINE_MAX_CHARS,
      )
      expect(renderedLine).toEndWith('... [truncated]')
      expect(renderedLine).not.toContain(oversizedSuffix)
    })
  })

  it('keeps clamped matches inline when spilling fails', async () => {
    await withOutputWriteFailure(async () => {
      const tail = 'tail-marker'
      const line = `needle ${'x'.repeat(100_000)} ${tail}`
      const result = await executeTool(
        grep,
        { page: 4, pattern: 'needle', over: 'ax' },
        { session: sessionWithSnapshot(line) },
      )
      const data = result.structuredContent as
        | {
            page: number
            over: string
            count: number
            matches: string[]
            contentLength: number
            writtenToFile: boolean
            outputWriteFailed: boolean
            error: string
          }
        | undefined
      const text = textOf(result)
      const renderedLine = text.split('\n')[1] ?? ''

      expect(result.isError).toBeFalsy()
      expect(data).toMatchObject({
        page: 4,
        over: 'ax',
        count: 1,
        matches: [expect.stringContaining('... [truncated]')],
        contentLength: line.length,
        writtenToFile: false,
        outputWriteFailed: true,
        error: expect.any(String),
      })
      expect(data).not.toHaveProperty('path')
      expect(renderedLine.length).toBeLessThanOrEqual(
        TOOL_LIMITS.GREP_MATCH_LINE_MAX_CHARS,
      )
      expect(renderedLine).toContain('... [truncated]')
      expect(data?.matches).toEqual([renderedLine])
      expect(text).toContain('could not be saved')
      expect(text).not.toContain(tail)
    })
  })

  it('searches inside same-site iframes', async () => {
    const inner = parseHTML('<html><body><p>Red kettle</p></body></html>')
    const session = sessionWithDocument(
      '<html><body><p>Main</p><iframe id="f" src="/inner"></iframe></body></html>',
      (document) => {
        Object.defineProperty(document.querySelector('#f'), 'contentDocument', {
          value: inner.document,
        })
      },
    )
    const result = await executeTool(
      grep,
      { page: 4, pattern: 'Red kettle', over: 'content' },
      { session },
    )
    expect(textOf(result)).toContain('Red kettle')
  })

  it('searches inside open shadow roots', async () => {
    const inner = parseHTML(
      '<html><body><div>Shadow total: 77 euro</div></body></html>',
    )
    const session = sessionWithDocument(
      '<html><body><div id="host"></div></body></html>',
      (document) => {
        Object.defineProperty(document.querySelector('#host'), 'shadowRoot', {
          value: inner.document.body,
        })
      },
    )
    const result = await executeTool(
      grep,
      { page: 4, pattern: 'Shadow total', over: 'content' },
      { session },
    )
    expect(textOf(result)).toContain('Shadow total: 77 euro')
  })

  it('keeps inline text on one line when the source has newlines', async () => {
    const session = sessionWithDocument(
      '<html><body><p>\n Total:\n <strong>100</strong>\n</p></body></html>',
    )
    const result = await executeTool(
      grep,
      { page: 4, pattern: 'Total: 100', over: 'content' },
      { session },
    )
    expect(textOf(result)).toContain('Total: 100')
  })

  it('keeps line breaks in preformatted text', async () => {
    const session = sessionWithDocument(
      '<html><body><pre>alpha\nbeta</pre></body></html>',
    )
    const result = await executeTool(
      grep,
      { page: 4, pattern: '^beta$', over: 'content' },
      { session },
    )
    expect(textOf(result)).toContain('beta')
  })

  it('searches text slotted into a shadow root', async () => {
    const shadow = parseHTML(
      '<html><body><div><slot></slot></div></body></html>',
    )
    const session = sessionWithDocument(
      '<html><body><my-button><span>Save draft</span></my-button></body></html>',
      (document) => {
        const host = document.querySelector('my-button') as HTMLElement
        const slot = shadow.document.querySelector('slot') as HTMLElement
        const light = host.querySelector('span') as HTMLElement
        Object.defineProperty(host, 'shadowRoot', {
          value: shadow.document.body,
        })
        Object.defineProperty(slot, 'assignedNodes', { value: () => [light] })
      },
    )
    const result = await executeTool(
      grep,
      { page: 4, pattern: 'Save draft', over: 'content' },
      { session },
    )
    expect(textOf(result)).toContain('Save draft')
  })

  it('treats non-breaking spaces as normal spaces', async () => {
    const session = sessionWithDocument(
      '<html><body><p>Total:&nbsp;100&nbsp;€</p><button>Pay&nbsp;now</button><p>Prix: 1\u202f000 €</p></body></html>',
    )
    for (const pattern of ['Total: 100', 'Pay now', 'Prix: 1 000']) {
      const result = await executeTool(
        grep,
        { page: 4, pattern, over: 'content' },
        { session },
      )
      expect([pattern, textOf(result)]).toEqual([
        pattern,
        expect.stringContaining(pattern),
      ])
    }
  })

  it('notes iframes that could not be searched', async () => {
    const session = sessionWithDocument(
      '<html><body><p>Hello</p><iframe src="https://other.test/a"></iframe></body></html>',
    )
    const result = await executeTool(
      grep,
      { page: 4, pattern: 'Hello', over: 'content' },
      { session },
    )
    expect(textOf(result)).toContain('not searched')
    expect(textOf(result)).toContain('iframe')
  })

  it('says how many matching lines were shown when the limit cuts them', async () => {
    const haystack = Array.from(
      { length: 120 },
      (_, index) => `Order ${index}`,
    ).join('\n')
    const result = await executeTool(
      grep,
      { page: 4, pattern: 'Order', over: 'ax' },
      { session: sessionWithSnapshot(haystack) },
    )
    const data = result.structuredContent as {
      count: number
      total?: number
      truncated?: boolean
    }
    expect(data.count).toBe(50)
    expect(data.total).toBe(120)
    expect(data.truncated).toBe(true)
    expect(textOf(result)).toContain('50 of 120')
    expect(textOf(result)).toContain('Order 49')
    expect(textOf(result)).not.toContain('Order 50')
  })

  it('does not turn a zero or negative limit into no matches', async () => {
    for (const limit of [0, -1]) {
      const result = await executeTool(
        grep,
        { page: 4, pattern: '^a$', over: 'ax', limit },
        { session: sessionWithSnapshot('a\na') },
      )
      const data = result.structuredContent as {
        count: number
        matches: string[]
      }
      expect([limit, data.matches]).toEqual([limit, ['a', 'a']])
      expect(textOf(result)).not.toContain('no matches')
    }
  })

  it('clamps requested limits to the shared maximum', async () => {
    const haystack = Array.from(
      { length: TOOL_LIMITS.GREP_MAX_MATCHES + 5 },
      (_, index) => `match ${index}`,
    ).join('\n')
    const result = await executeTool(
      grep,
      {
        page: 4,
        pattern: 'match',
        over: 'ax',
        limit: TOOL_LIMITS.GREP_MAX_MATCHES + 100,
      },
      { session: sessionWithSnapshot(haystack) },
    )

    expect(result.isError).toBeFalsy()
    expect(result.structuredContent).toEqual({
      page: 4,
      over: 'ax',
      count: TOOL_LIMITS.GREP_MAX_MATCHES,
      matches: Array.from(
        { length: TOOL_LIMITS.GREP_MAX_MATCHES },
        (_, index) => `match ${index}`,
      ),
      total: TOOL_LIMITS.GREP_MAX_MATCHES + 5,
      truncated: true,
    })
    expect(textOf(result)).toContain(
      `match ${TOOL_LIMITS.GREP_MAX_MATCHES - 1}`,
    )
    expect(textOf(result)).not.toContain(
      `match ${TOOL_LIMITS.GREP_MAX_MATCHES}`,
    )
  })
})
