import { beforeEach, describe, expect, it, mock } from 'bun:test'

const requestedTabIds: number[] = []

// Stands in for the content script round trip: tab 2 has no listener, which is
// what chrome.tabs.sendMessage rejects with on a tab the script never reached.
mock.module('./runtimeMessages', () => ({
  RuntimeMessageType: { getPageContext: 'runtime.getPageContext' },
  sendRuntimeMessage: async (
    _type: string,
    _data: undefined,
    tabId: number,
  ) => {
    requestedTabIds.push(tabId)
    if (tabId === 2) throw new Error('Could not establish connection')
    // Tab 4's page is blocked and never answers.
    if (tabId === 4) return new Promise(() => {})
    return {
      url: `https://tab${tabId}.test`,
      title: `Tab ${tabId}`,
      headings: [],
      text: 'body',
    }
  },
}))

// Imported after the mock: the real module reaches the webextension polyfill,
// which refuses to load outside an extension in this test environment.
const { readPageContexts } = await import('./read-page-context')

describe('readPageContexts', () => {
  beforeEach(() => {
    requestedTabIds.length = 0
  })

  it('reads each distinct web tab once', async () => {
    const pages = await readPageContexts([
      { id: 1, url: 'https://one.test' },
      { id: 1, url: 'https://one.test' },
      { id: 3, url: 'chrome://settings' },
      { url: 'https://no-id.test' },
    ])

    expect([...pages.keys()]).toEqual([1])
    expect(pages.get(1)?.title).toBe('Tab 1')
    expect(requestedTabIds).toEqual([1])
  })

  it('drops a tab that cannot be read instead of failing the send', async () => {
    const pages = await readPageContexts([
      { id: 1, url: 'https://one.test' },
      { id: 2, url: 'https://two.test' },
    ])

    expect([...pages.keys()]).toEqual([1])
    expect(requestedTabIds.sort()).toEqual([1, 2])
  })

  it('sends without a page that never answers', async () => {
    const pages = await readPageContexts(
      [
        { id: 1, url: 'https://one.test' },
        { id: 4, url: 'https://blocked.test' },
      ],
      30,
    )

    expect([...pages.keys()]).toEqual([1])
  })
})
