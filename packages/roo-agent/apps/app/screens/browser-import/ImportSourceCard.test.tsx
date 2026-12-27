import { beforeEach, expect, it, mock } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { parseHTML } from 'linkedom'
import { act, createElement } from 'react'

const dom = parseHTML('<!doctype html><html><body></body></html>')
Object.assign(globalThis, {
  window: Object.assign(dom.window, { event: undefined }),
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  Node: dom.Node,
  getComputedStyle: () => ({}),
  IS_REACT_ACT_ENVIRONMENT: true,
})

const FILE = '/tmp/made-up-export/Passwords from Microsoft Edge.csv'
let deleteFails = false
let finishDelete: (() => void) | undefined
const deletedFolders: string[] = []

mock.module('@/modules/browser-import/browser-import.api', () => ({
  readImportBookmarks: async () => [],
  readImportHistory: async () => [],
  exportImportPasswords: async () => ({
    directory: '/tmp/made-up-export',
    files: [FILE],
    expiresAt: Date.now() + 600_000,
    count: 2,
    skipped: 0,
  }),
  deletePasswordFiles: async (directory: string) => {
    if (deleteFails) throw new Error('The file is in use')
    await new Promise<void>((resolve) => {
      finishDelete = resolve
    })
    deletedFolders.push(directory)
    return { removed: 1 }
  },
  openFullDiskAccessSettings: async () => ({ opened: true }),
  getImportSources: async () => ({ supported: true, sources: [] }),
}))

const { createRoot } = await import('react-dom/client')
const { ImportSourceCard } = await import('./ImportSourceCard')

const sourceNamed = (id: string) =>
  ({
    id,
    browser: 'edge',
    browserName: 'Microsoft Edge',
    profileId: 'Default',
    profileName: 'Personal',
    importFolderTitle: 'Imported from Microsoft Edge',
    data: {
      bookmarks: { available: false, method: 'roo' },
      history: { available: false, method: 'roo' },
      passwords: { available: true, method: 'roo' },
    },
  }) as never

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5))
  })

async function openCard(sourceId: string) {
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const root = createRoot(container as unknown as Element)
  await act(async () =>
    root.render(
      createElement(
        QueryClientProvider,
        { client: new QueryClient() },
        createElement(ImportSourceCard, {
          source: sourceNamed(sourceId),
          historyNote: '',
          onRetryDetection: () => {},
        }),
      ),
    ),
  )
  return {
    text: () => container.textContent ?? '',
    click: async (label: string) => {
      const button = [...container.querySelectorAll('button')].find(
        (candidate) => candidate.textContent?.trim() === label,
      )
      if (!button) throw new Error(`No button "${label}"`)
      await act(async () => {
        button.dispatchEvent(
          new dom.window.Event('click', { bubbles: true, cancelable: true }),
        )
      })
      await settle()
    },
    leave: async () => {
      await act(async () => root.unmount())
      container.remove()
    },
  }
}

beforeEach(() => {
  deleteFails = false
  finishDelete = undefined
  deletedFolders.length = 0
})

it('does not offer a deleted password file again after coming back', async () => {
  const card = await openCard('edge:deleted')
  await card.click('Import')
  expect(card.text()).toContain(FILE)
  await card.click('Done, delete the file')
  finishDelete?.()
  await settle()
  expect(deletedFolders).toEqual(['/tmp/made-up-export'])
  expect(card.text()).toContain('The password file was deleted.')
  expect(card.text()).not.toContain(FILE)
  await card.leave()

  const again = await openCard('edge:deleted')
  expect(again.text()).not.toContain(FILE)
  expect(again.text()).not.toContain('file ready')
  await again.click('Import')
  expect(again.text()).toContain(FILE)
  await again.leave()
})

it('forgets the file when the page is left before the deletion ends', async () => {
  const card = await openCard('edge:left')
  await card.click('Import')
  await card.click('Done, delete the file')
  await card.leave()
  finishDelete?.()
  await settle()

  const again = await openCard('edge:left')
  expect(again.text()).not.toContain(FILE)
  await again.leave()
})

it('keeps offering a password file that could not be deleted', async () => {
  deleteFails = true
  const card = await openCard('edge:failed')
  await card.click('Import')
  await card.click('Done, delete the file')
  expect(card.text()).toContain('Could not delete the file: The file is in use')
  expect(card.text()).toContain(FILE)
  await card.leave()

  const again = await openCard('edge:failed')
  expect(again.text()).toContain(FILE)
  await again.leave()
})
