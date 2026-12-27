import { afterAll, beforeEach, expect, it, mock } from 'bun:test'

let settingsEnabled = true
let settingsCalls = 0
let getTabCalls = 0
let attempts = 0
let failing = true
let holdSettings: Promise<void> | null = null
let tab = {
  id: 7,
  url: 'https://shop.test/betaword',
  title: 'Beta',
  incognito: false,
} as chrome.tabs.Tab
let tab2: chrome.tabs.Tab | undefined
const captures: Array<Record<string, unknown>> = []

mock.module('@/lib/browser/helpers', () => ({
  getAgentServerUrl: async () => 'http://127.0.0.1:9100',
}))
mock.module('@/modules/browsing-memory/browsing-memory.api', () => ({
  getBrowsingMemorySettings: async () => {
    settingsCalls++
    if (holdSettings) await holdSettings
    return { enabled: settingsEnabled }
  },
  browsingMemoryRequest: async (path: string, init?: RequestInit) => {
    attempts++
    if (failing) throw new TypeError('Failed to fetch')
    await Bun.sleep(20)
    captures.push({
      path,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    })
    return { status: 'queued' }
  },
}))
mock.module('@/modules/browsing-memory/browsing-memory.storage', () => ({
  browsingMemoryEnabledHint: {
    getValue: async () => true,
    setValue: async () => {},
    watch: () => () => {},
  },
}))

type TabListener = (
  tabId: number,
  changeInfo: { status?: string },
  tab: chrome.tabs.Tab,
) => void
let listener: TabListener | undefined
;(globalThis as unknown as { chrome: unknown }).chrome = {
  tabs: {
    get: async (id: number) => {
      getTabCalls++
      if (tab.id === id) return tab
      if (tab2?.id === id) return tab2
      throw new Error('No tab with id')
    },
    onUpdated: { addListener: (fn: TabListener) => (listener = fn) },
  },
}

let clock = 1_000_000
const realNow = Date.now
Date.now = () => clock
afterAll(() => {
  Date.now = realNow
})

const { browsingMemoryCapture } = await import('./browsingMemoryCapture')
browsingMemoryCapture()

beforeEach(() => {
  clock += 61_000
  settingsEnabled = true
  settingsCalls = 0
  getTabCalls = 0
  attempts = 0
  failing = true
  holdSettings = null
  tab2 = undefined
  captures.length = 0
  tab = {
    id: 7,
    url: 'https://shop.test/betaword',
    title: 'Beta',
    incognito: false,
  } as chrome.tabs.Tab
})

async function waitFor(check: () => boolean, ms = 1_000) {
  const start = performance.now()
  while (!check()) {
    if (performance.now() - start > ms) throw new Error('timed out')
    await Bun.sleep(10)
  }
}

it('sends a page again once the server is up if the tab still shows it', async () => {
  listener?.(7, { status: 'complete' }, tab)
  await waitFor(() => attempts >= 1)
  failing = false
  await waitFor(() => captures.length >= 1)
  expect(captures).toEqual([
    {
      path: '/capture',
      body: {
        tabId: 7,
        url: 'https://shop.test/betaword',
        title: 'Beta',
      },
    },
  ])
  expect(getTabCalls).toBeGreaterThanOrEqual(1)
  expect(settingsCalls).toBeGreaterThanOrEqual(2)
})

it('does not send a page late after the tab moved on', async () => {
  listener?.(7, { status: 'complete' }, tab)
  await waitFor(() => attempts >= 1)
  tab = { ...tab, url: 'https://shop.test/other' }
  await Bun.sleep(150)
  expect(attempts).toBe(1)
  expect(captures).toEqual([])
})

it('does not send a page late after browsing memory was turned off', async () => {
  listener?.(7, { status: 'complete' }, tab)
  await waitFor(() => attempts >= 1)
  settingsEnabled = false
  await Bun.sleep(150)
  expect(attempts).toBe(1)
  expect(captures).toEqual([])
})

it('stops retrying a page once the wait for the server runs out', async () => {
  listener?.(7, { status: 'complete' }, tab)
  await waitFor(() => attempts >= 1)
  clock += 6 * 60_000
  failing = false
  await Bun.sleep(200)
  expect(captures).toEqual([])
})

it('does not run two retry passes over the same captures at once', async () => {
  tab2 = {
    id: 8,
    url: 'https://shop.test/gamma',
    title: 'Gamma',
    incognito: false,
  } as chrome.tabs.Tab
  listener?.(7, { status: 'complete' }, tab)
  listener?.(8, { status: 'complete' }, tab2)
  await waitFor(() => attempts >= 2)

  failing = false
  let release!: () => void
  holdSettings = new Promise<void>((resolve) => {
    release = resolve
  })
  await waitFor(() => settingsCalls >= 2)

  // A report whose delivery fails asks for a retry while the pass waits.
  failing = true
  listener?.(8, { status: 'complete' }, tab2)
  await waitFor(() => attempts >= 3)
  failing = false
  await Bun.sleep(150)
  expect(settingsCalls).toBe(2)

  release()
  holdSettings = null
  await waitFor(() => captures.length >= 2)
  await Bun.sleep(100)
  expect(captures).toHaveLength(2)
})
