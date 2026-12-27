import { afterAll, expect, it, mock } from 'bun:test'

const sent: unknown[] = []
const handlers = new Map<string, (data: unknown) => unknown>()
mock.module('@/lib/messaging/runtime/runtimeMessages', () => ({
  RuntimeMessageType: {
    getPageContext: 'runtime.getPageContext',
    selectedText: 'runtime.selectedText',
  },
  onRuntimeMessage: (type: string, handler: (data: unknown) => unknown) => {
    handlers.set(type, handler)
  },
  sendRuntimeMessage: async (_type: string, data: unknown) => {
    sent.push(data)
  },
}))

const listeners = new Map<string, (event: unknown) => void>()
let marked = ''
const longText = `${'x'.repeat(10009 - 'LAST LINE'.length)}LAST LINE`
const scope = globalThis as unknown as Record<string, unknown>
const before = { window: scope.window, document: scope.document }
scope.window = {
  getSelection: () => ({ toString: () => marked }),
  location: { href: 'https://a.example/long' },
  addEventListener: (type: string, listener: (event: unknown) => void) =>
    listeners.set(`window:${type}`, listener),
}
scope.document = {
  title: 'Long page',
  body: { innerText: longText },
  querySelectorAll: () => [],
  querySelector: () => null,
  addEventListener: (type: string, listener: (event: unknown) => void) =>
    listeners.set(type, listener),
}
scope.defineContentScript = (definition: unknown) => definition
afterAll(() => {
  Object.assign(scope, before)
  delete scope.defineContentScript
})

it('records that a long selection and page text were cut', async () => {
  const script = (await import('@/entrypoints/selection.content'))
    .default as unknown as { main: () => void }
  script.main()
  expect(sent).toEqual([null])

  marked = longText
  listeners.get('mouseup')?.({ isTrusted: true })
  expect(sent[1]).toMatchObject({
    text: 'x'.repeat(5000),
    truncated: true,
    totalLength: 10009,
  })
  expect((sent[1] as { text: string }).text).not.toContain('LAST LINE')

  const page = await handlers.get('runtime.getPageContext')?.(undefined)
  expect(page).toMatchObject({
    text: 'x'.repeat(5000),
    textTruncated: true,
    textTotalLength: 10009,
  })
})
