import { expect, it, mock } from 'bun:test'
import { parseHTML } from 'linkedom'
import { act, createElement } from 'react'

const dom = parseHTML('<!doctype html><html><body></body></html>')
Object.assign(globalThis, {
  window: Object.assign(dom.window, { event: undefined }),
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  Node: dom.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
})

let releaseBookmarks: () => void = () => {}
let reads = 0
let writes = 0

mock.module('./browser-import.api', () => ({
  readImportBookmarks: async () => {
    reads++
    return await new Promise<Array<{ title: string; url: string }>>(
      (resolve) => {
        releaseBookmarks = () =>
          resolve([{ title: 'Example', url: 'https://example.com' }])
      },
    )
  },
  readImportHistory: async () => [],
  exportImportPasswords: async () => ({}),
  deletePasswordFiles: async () => {},
  openFullDiskAccessSettings: async () => {},
  getImportSources: async () => ({
    supported: true,
    sources: [],
    limits: { historyEntries: 1000, historyDays: 90 },
  }),
}))
mock.module('./browser-import.writers', () => ({
  chromeBookmarksApi: {},
  chromeHistoryApi: {},
  writeBookmarks: async (
    _api: unknown,
    _title: string,
    _bookmarks: unknown,
    onProgress?: (done: number) => void,
  ) => {
    writes++
    onProgress?.(1)
    return { added: 1, skipped: 0, failed: 0 }
  },
  writeHistory: async () => ({ added: 0, skipped: 0, failed: 0 }),
}))

const { createRoot } = await import('react-dom/client')
const { useSourceImport } = await import('./browser-import.hooks')

const source = {
  id: 'edge:Default',
  browser: 'edge',
  browserName: 'Microsoft Edge',
  profileId: 'Default',
  profileName: 'Personal',
  importFolderTitle: 'Imported from Microsoft Edge',
  data: {
    bookmarks: { available: true, method: 'roo' },
    history: { available: false, method: 'roo' },
    passwords: { available: false, method: 'roo' },
  },
} as never

function mount() {
  let view: ReturnType<typeof useSourceImport>
  function Probe() {
    view = useSourceImport(source)
    return null
  }
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const root = createRoot(container as unknown as Element)
  return {
    render: () => act(async () => root.render(createElement(Probe))),
    view: () => view,
    unmount: async () => {
      await act(async () => root.unmount())
      container.remove()
    },
  }
}

it('keeps an import and its result after the card is gone and refuses a second run', async () => {
  const first = mount()
  await first.render()
  let started: Promise<unknown> = Promise.resolve()
  await act(async () => {
    started = first.view().run.mutate(['bookmarks']) as Promise<unknown>
    await Promise.resolve()
  })
  expect(first.view().run.isPending).toBe(true)
  expect(reads).toBe(1)
  await first.unmount()

  const second = mount()
  await second.render()
  expect(second.view().run.isPending).toBe(true)
  await act(async () => {
    void second.view().run.mutate(['bookmarks'])
    await Promise.resolve()
  })
  expect(reads).toBe(1)
  await act(async () => {
    releaseBookmarks()
    await started
  })
  expect(writes).toBe(1)
  expect(second.view().run.isPending).toBe(false)
  expect(second.view().progress).toBeNull()
  expect(second.view().results).toEqual([
    {
      type: 'bookmarks',
      status: 'done',
      counts: { added: 1, skipped: 0, failed: 0 },
    },
  ])
  await second.unmount()
})
