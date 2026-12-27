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

it('does not save the same selection again on later clicks', async () => {
  const script = (await import('@/entrypoints/selection.content'))
    .default as unknown as { main: () => void }
  script.main()
  sent.length = 0

  marked = 'a marked paragraph'
  await mouseUp()
  expect(sent).toHaveLength(1)

  // A click on a page button while the text stays marked, also after the
  // panel removed the quote.
  await mouseUp()
  expect(sent).toHaveLength(1)

  // Selecting new text again does save it.
  marked = ''
  await mouseUp()
  marked = 'a marked paragraph'
  await mouseUp()
  expect(sent).toHaveLength(3)
  expect(sent[2]).toMatchObject({ text: 'a marked paragraph' })

  // Selecting that same paragraph again saves it again, even though the
  // panel sent or dismissed the earlier quote.
  listeners.get('selectstart')?.({ isTrusted: true })
  await mouseUp()
  expect(sent).toHaveLength(4)
  expect(sent[3]).toMatchObject({ text: 'a marked paragraph' })

  // A selectstart the page makes up does not attach the quote again.
  listeners.get('selectstart')?.({ isTrusted: false })
  await mouseUp()
  expect(sent).toHaveLength(4)
})
