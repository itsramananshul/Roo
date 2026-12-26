import { describe, expect, it } from 'bun:test'
import { renderHtmlToPdf } from './document-pdf'
import type { ToolContext } from './framework'

/** A tab that records what is printed; `evaluate` stands in for the page. */
function fakeTab(evaluate: (expression: string) => unknown = () => true) {
  const printed: Record<string, unknown>[] = []
  const session = {
    Page: {
      getFrameTree: async () => ({ frameTree: { frame: { id: 'main' } } }),
      setDocumentContent: async () => {},
      printToPDF: async (options: Record<string, unknown>) => {
        printed.push(options)
        return { data: '' }
      },
    },
    Runtime: {
      evaluate: async ({ expression }: { expression: string }) => ({
        result: { value: await evaluate(expression) },
      }),
    },
  }
  const ctx = {
    session: {
      pages: {
        newPage: async () => 1,
        getSession: async () => ({ session }),
        close: async () => {},
      },
    },
  } as unknown as Pick<ToolContext, 'session' | 'defaultWindowId'>
  return { ctx, printed }
}

describe('renderHtmlToPdf', () => {
  it('leaves turning the paper for landscape to the browser', async () => {
    const { ctx, printed } = fakeTab()
    for (const landscape of [true, false]) {
      await renderHtmlToPdf(ctx, '<h1>Hi</h1>', {
        paperSize: 'letter',
        landscape,
      })
    }
    // Chromium swaps width and height itself; swapping here too undoes it.
    expect(printed).toMatchObject([
      { landscape: true, paperWidth: 8.5, paperHeight: 11 },
      { landscape: false, paperWidth: 8.5, paperHeight: 11 },
    ])
  })
})
