import { afterAll, beforeEach, expect, it, mock } from 'bun:test'

let settingsEnabled = true
let settingsCalls = 0
let getTabCalls = 0
let attempts = 0
let failing = true
let tab = {
  id: 7,
  url: 'https://shop.test/betaword',
  title: 'Beta',
  incognito: false,
} as chrome.tabs.Tab
const captures: Array<Record<string, unknown>> = []

mock.module('@/lib/browser/helpers', () => ({
  getAgentServerUrl: async () => 'http://127.0.0.1:9100',
}))
mock.module('@/modules/browsing-memory/browsing-memory.api', () => ({
  getBrowsingMemorySettings: async () => {
    settingsCalls++
    return { enabled: settingsEnabled }
  },
  browsingMemoryRequest: async (path: string, init?: RequestInit) => {
    attempts++
    if (failing) throw new TypeError('Failed to fetch')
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
      if (tab.id !== id) throw new Error('No tab with id')
      return tab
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
