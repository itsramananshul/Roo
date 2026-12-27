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

  it('answers JavaScript dialogs in its hidden tab', async () => {
    const answers: boolean[] = []
    const listeners = new Set<(dialog: unknown) => void>()
    let wake = () => {}
    const tracker = {
      supported: true,
      pendingDialog: () => undefined,
      onDialog: (_pageId: number, listener: (dialog: unknown) => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      clearDialog: () => {},
    }
    const page = {
      getFrameTree: async () => ({ frameTree: { frame: { id: 'main' } } }),
      setDocumentContent: async () => {
        for (const listener of [...listeners]) {
          listener({ pageId: 1, type: 'alert', message: 'Hi' })
        }
        await Promise.race([
          new Promise<void>((resolve) => {
            wake = resolve
          }),
          Bun.sleep(100).then(() => {
            throw new Error('the alert blocked the page')
          }),
        ])
      },
      handleJavaScriptDialog: async ({ accept }: { accept: boolean }) => {
        answers.push(accept)
        wake()
      },
      printToPDF: async () => ({ data: '' }),
    }
    const session = {
      Page: page,
      Runtime: { evaluate: async () => ({ result: { value: true } }) },
    }
    const ctx = {
      session: {
        pageUi: tracker,
        pages: {
          newPage: async () => 1,
          getSession: async () => ({ session }),
          close: async () => {},
        },
      },
    } as unknown as Pick<ToolContext, 'session' | 'defaultWindowId'>

    await renderHtmlToPdf(ctx, '<h1>Hi</h1>', { paperSize: 'a4' })
    expect(answers).toEqual([true])
  })

  it('waits for a document that a script is still holding up', async () => {
    // A page whose parser waits for an online script: the rest of the
    // document, the image included, does not exist yet.
    const page = Object.assign(new EventTarget(), {
      readyState: 'loading',
      images: [] as unknown[],
      fonts: { ready: Promise.resolve() },
    })
    const { ctx, printed } = fakeTab((expression) =>
      new Function('document', `return ${expression}`)(page),
    )
    const done = renderHtmlToPdf(ctx, '<script src="slow.js"></script>', {
      paperSize: 'a4',
    })
    await Bun.sleep(20)
    expect(printed).toHaveLength(0)

    const image = Object.assign(new EventTarget(), { complete: false })
    page.images.push(image)
    page.readyState = 'complete'
    page.dispatchEvent(new Event('readystatechange'))
    await Bun.sleep(20)
    expect(printed).toHaveLength(0)

    image.dispatchEvent(new Event('load'))
    await done
    expect(printed).toHaveLength(1)
  })
})
