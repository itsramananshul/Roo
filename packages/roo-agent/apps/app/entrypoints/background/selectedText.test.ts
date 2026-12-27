import { afterAll, expect, it, mock } from 'bun:test'

const stored: Record<string, unknown> = {
  'local:selectedTextMap': { 7: { text: 'left behind by an older version' } },
}
type Message = { data: unknown; sender: { tab?: { id: number } } }
let receive: (message: Message) => Promise<void>
let closeTab: (tabId: number) => void
let historyChanged: (details: { tabId: number }) => void

mock.module('@wxt-dev/storage', () => ({
  storage: {
    defineItem: (key: string, options: { defaultValue: unknown }) => ({
      getValue: async () => stored[key] ?? options.defaultValue,
      setValue: async (value: unknown) => {
        stored[key] = value
      },
    }),
    removeItem: async (key: string) => {
      delete stored[key]
    },
  },
}))
mock.module('@/lib/messaging/runtime/runtimeMessages', () => ({
  RuntimeMessageType: { selectedText: 'runtime.selectedText' },
  onRuntimeMessage: (_type: string, handler: typeof receive) => {
    receive = handler
  },
}))

const realChrome = Reflect.get(globalThis, 'chrome')
Reflect.set(globalThis, 'chrome', {
  tabs: {
    onRemoved: {
      addListener: (listener: typeof closeTab) => {
        closeTab = listener
      },
    },
  },
  webNavigation: {
    onHistoryStateUpdated: {
      addListener: (listener: typeof historyChanged) => {
        historyChanged = listener
      },
    },
  },
})
afterAll(() => Reflect.set(globalThis, 'chrome', realChrome))

const settled = () => new Promise((resolve) => setTimeout(resolve, 0))

it('keeps marked text in memory only, for as long as its tab is open', async () => {
  const { selectedText } = await import('./selectedText')
  selectedText()
  await settled()
  expect(stored).toEqual({})

  const page = { pageUrl: 'https://a.example/', pageTitle: 'A' }
  const mark = (id: number, text: string | null) =>
    receive({ data: text && { text, ...page }, sender: { tab: { id } } })
  await mark(1, 'one')
  await mark(2, 'two')
  await mark(3, 'three')

  // Nothing under a `local:` key, which would be written to disk.
  expect(Object.keys(stored)).toEqual(['session:selectedTextMap'])
  const texts = () =>
    Object.values(
      stored['session:selectedTextMap'] as Record<string, { text: string }>,
    ).map(({ text }) => text)
  expect(texts()).toEqual(['one', 'two', 'three'])

  await mark(1, null)
  expect(texts()).toEqual(['two', 'three'])

  closeTab(2)
  await settled()
  expect(texts()).toEqual(['three'])
})

it('clears a tab selection on a history state change', async () => {
  const { selectedText } = await import('./selectedText')
  selectedText()
  receive({
    data: {
      text: 'old view',
      pageUrl: 'https://a.example/one',
      pageTitle: 'A',
    },
    sender: { tab: { id: 9 } },
  })
  historyChanged({ tabId: 9 })
  await settled()
  await settled()
  const map = stored['session:selectedTextMap'] as Record<string, unknown>
  expect(map['9']).toBeUndefined()
})

it('does not lose a clear when several tabs send at once', async () => {
  stored['session:selectedTextMap'] = {
    '1': {
      text: 'one',
      pageUrl: 'https://a.example/',
      pageTitle: 'A',
      tabId: 1,
      timestamp: 1,
    },
  }
  const { selectedText } = await import('./selectedText')
  selectedText()
  await settled()
  await Promise.all([
    receive({ data: null, sender: { tab: { id: 1 } } }),
    receive({
      data: { text: 'two', pageUrl: 'https://b.example/', pageTitle: 'B' },
      sender: { tab: { id: 2 } },
    }),
  ])
  const map = stored['session:selectedTextMap'] as Record<
    string,
    { text: string }
  >
  expect(map['1']).toBeUndefined()
  expect(map['2']?.text).toBe('two')
})
