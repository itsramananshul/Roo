import { afterEach, expect, it, mock } from 'bun:test'
import type { ReactElement } from 'react'
import { handlersOf, removeDialog, showDialog } from '@/lib/testing/dialog-dom'

const choosePath = mock(async () => ({ name: 'Picked', path: '/tmp/picked' }))
const selectFolder = mock(async () => {})
const removeFolder = mock(async () => {})
const clearSelection = mock(async () => {})
const selectProvider = mock(() => {})

mock.module('@/lib/llm-providers/providerIcons', () => ({
  ProviderIcon: () => null,
}))
mock.module('@/components/agents/agent-brand-marks', () => ({
  BRAND_MARKS: {},
}))
mock.module('@/lib/browser/adapter', () => ({
  getRooAdapter: () => ({ choosePath }),
}))
mock.module('@/modules/workspace/workspace.hooks', () => ({
  useWorkspace: () => ({
    recentFolders: [
      { id: 'taxes', name: 'Taxes', path: '/tmp/taxes', addedAt: 1 },
    ],
    selectedFolder: {
      id: 'taxes',
      name: 'Taxes',
      path: '/tmp/taxes',
      addedAt: 1,
    },
    selectFolder,
    addFolder: selectFolder,
    removeFolder,
    clearSelection,
  }),
}))
mock.module('@/modules/agents/scan-refresh.hooks', () => ({
  useProviderModelStatus: () => ({ data: [] }),
  useScanAndRefresh: () => ({
    mutateAsync: async () => ({}),
    isPending: false,
    phase: 'idle',
    ready: true,
  }),
}))

const { act, createElement } = await import('react')
const { WorkspaceSelector } = await import('./workspace-selector')
const { ChatProviderSelector } = await import('../chat/ChatProviderSelector')

afterEach(removeDialog)

async function open(options: { triggerText: string; element: ReactElement }) {
  await showDialog(options.element)
  const trigger = [...document.querySelectorAll('button')].find(
    (button) => button.textContent?.trim() === options.triggerText,
  )
  if (!trigger) throw new Error(`missing trigger ${options.triggerText}`)
  await act(async () => {
    handlersOf(trigger).onClick({ defaultPrevented: false })
  })
}

function enter(element: Element | null | undefined) {
  if (!element) throw new Error('missing element')
  const event = new window.Event('keydown', {
    bubbles: true,
    cancelable: true,
  })
  Object.assign(event, { key: 'Enter' })
  element.dispatchEvent(event)
  return event
}

const buttonWithText = (text: string) =>
  [...document.querySelectorAll('button')].find(
    (button) => button.textContent?.trim() === text,
  )

it('shows Remove from recents when it has keyboard focus', async () => {
  await open({
    triggerText: 'Folder',
    element: createElement(
      WorkspaceSelector,
      null,
      createElement('button', { type: 'button' }, 'Folder'),
    ),
  })
  const remove = document.querySelector(
    'button[aria-label^="Remove Taxes"]',
  ) as HTMLElement | null
  expect(remove).not.toBeNull()
  expect(remove?.className).toContain('focus-visible:opacity-100')
})

it('lets Enter on Choose a different folder reach the button', async () => {
  await open({
    triggerText: 'Folder',
    element: createElement(
      WorkspaceSelector,
      null,
      createElement('button', { type: 'button' }, 'Folder'),
    ),
  })
  expect(
    enter(buttonWithText('Choose a different folder')).defaultPrevented,
  ).toBe(false)
  expect(clearSelection).not.toHaveBeenCalled()
})

it('lets Enter on Remove from recents reach the button', async () => {
  await open({
    triggerText: 'Folder',
    element: createElement(
      WorkspaceSelector,
      null,
      createElement('button', { type: 'button' }, 'Folder'),
    ),
  })
  const remove = document.querySelector(
    'button[aria-label="Remove Taxes from recents"]',
  )
  expect(enter(remove).defaultPrevented).toBe(false)
  expect(clearSelection).not.toHaveBeenCalled()
})

it('lets Enter on Add Provider reach the button', async () => {
  await open({
    triggerText: 'Fake B',
    element: createElement(
      ChatProviderSelector,
      {
        providers: [
          { kind: 'llm', id: 'a', name: 'Fake A', type: 'openai' },
          { kind: 'llm', id: 'b', name: 'Fake B', type: 'openai' },
        ],
        selectedProvider: {
          kind: 'llm',
          id: 'b',
          name: 'Fake B',
          type: 'openai',
        },
        onSelectProvider: selectProvider,
      },
      createElement('button', { type: 'button' }, 'Fake B'),
    ),
  })
  expect(enter(buttonWithText('Add Provider')).defaultPrevented).toBe(false)
  expect(selectProvider).not.toHaveBeenCalled()
})
