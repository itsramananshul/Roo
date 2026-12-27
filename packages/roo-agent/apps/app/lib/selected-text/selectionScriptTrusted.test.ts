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

it('clears the previous page selection and takes only text the user marks', async () => {
  const script = (await import('@/entrypoints/selection.content'))
    .default as unknown as { main: () => void }
  script.main()
  expect(sent).toEqual([null])

  const mouseUp = async (isTrusted: boolean) => {
    listeners.get('mouseup')?.({ isTrusted })
    if (isTrusted) await tick()
  }

  marked = 'hidden orders'
  await mouseUp(false)
  expect(sent).toEqual([null])

  marked = 'marked by the user'
  await mouseUp(true)
  expect(sent).toEqual([
    null,
    {
      text: 'marked by the user',
      pageUrl: 'https://a.example/',
      pageTitle: 'A',
    },
  ])

  // Nor can the page take the user's quote away again.
  marked = ''
  await mouseUp(false)
  expect(sent).toHaveLength(2)

  listeners.get('window:pageshow')?.({ persisted: true })
  expect(sent).toHaveLength(3)
  expect(sent[2]).toBeNull()
  listeners.get('window:popstate')?.({})
  expect(sent).toHaveLength(4)
  expect(sent[3]).toBeNull()
})
