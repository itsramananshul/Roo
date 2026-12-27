import { afterAll, expect, it, mock } from 'bun:test'

const sent: unknown[] = []
mock.module('@/lib/messaging/runtime/runtimeMessages', () => ({
  RuntimeMessageType: {
    getPageContext: 'runtime.getPageContext',
    selectedText: 'runtime.selectedText',
  },
  onRuntimeMessage: () => {},
  sendRuntimeMessage: async (_type: string, data: unknown) => {
    sent.push(data)
  },
}))

const listeners = new Map<string, (event: unknown) => void>()
let marked = ''
const scope = globalThis as unknown as Record<string, unknown>
const before = { window: scope.window, document: scope.document }
scope.window = {
  getSelection: () => ({ toString: () => marked }),
  location: { href: 'https://a.example/' },
  addEventListener: (type: string, listener: (event: unknown) => void) =>
    listeners.set(`window:${type}`, listener),
}
scope.document = {
  title: 'A',
  addEventListener: (type: string, listener: (event: unknown) => void) =>
    listeners.set(type, listener),
}
scope.defineContentScript = (definition: unknown) => definition
afterAll(() => {
  Object.assign(scope, before)
  delete scope.defineContentScript
})

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
const mouseUp = async () => {
  listeners.get('mouseup')?.({ isTrusted: true })
  await tick()
}

it('unmarks the quote when a click clears the selection after mouseup', async () => {
  const script = (await import('@/entrypoints/selection.content'))
    .default as unknown as { main: () => void }
  script.main()
  sent.length = 0

  marked = 'a marked paragraph'
  await mouseUp()
  expect(sent).toHaveLength(1)

  listeners.get('mouseup')?.({ isTrusted: true })
  // Chromium clears the selection only after the mouseup event has run.
  marked = ''
  await tick()

  expect(sent).toEqual([
    {
      text: 'a marked paragraph',
      pageUrl: 'https://a.example/',
      pageTitle: 'A',
    },
    null,
  ])
})
