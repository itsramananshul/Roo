/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, expect, it, mock } from 'bun:test'
import {
  connected,
  mountTree,
  OPENAI,
  resetServer,
} from '@/modules/chat/chat-session.test-harness'
import { consumePendingHomeMessage } from '@/modules/chat/pending-home-message'

/** Saves the default provider, which every send from here does first. */
let saveDefault: () => Promise<void>
mock.module('@/modules/llm-providers/llm-providers.hooks', () => ({
  useLlmProviders: () => ({
    providers: connected.providers,
    selectedProvider: OPENAI,
    storedDefaultTargetId: OPENAI.id,
    setDefaultProvider: () => saveDefault(),
    isLoading: false,
  }),
}))
mock.module('@/modules/browser/capabilities.hooks', () => ({
  useCapabilities: () => ({ supports: () => true, isLoading: false }),
}))
mock.module('@/screens/newtab/index/import-hint.hooks', () => ({
  useShowImportHint: () => false,
}))
mock.module('@/screens/newtab/index/ImportDataHint', () => ({
  ImportDataHint: () => null,
}))
mock.module('@/screens/newtab/index/RecentSites', () => ({
  RecentSites: () => null,
}))
mock.module('@/screens/newtab/index/ScheduleResults', () => ({
  ScheduleResults: () => null,
}))
mock.module('@/components/chat/ChatProviderSelector', () => ({
  ChatProviderSelector: () => null,
}))
mock.module('@/components/elements/AppSelector', () => ({
  AppSelector: () => null,
}))
mock.module('@/components/elements/tab-picker-popover', () => ({
  TabPickerPopover: () => null,
}))
mock.module('@/components/elements/workspace-selector', () => ({
  WorkspaceSelector: () => null,
}))
mock.module('@/modules/mcp/user-integrations.hooks', () => ({
  useGetUserMCPIntegrations: () => ({ data: undefined }),
}))
mock.module('@/modules/workspace/workspace.hooks', () => ({
  useWorkspace: () => ({ selectedFolder: null }),
}))
mock.module('@/screens/sidepanel/index/ChatAccessModeToggle', () => ({
  ChatAccessModeToggle: () => null,
}))

const { createElement } = await import('react')
const { useLocation } = await import('react-router')
const { toast } = await import('sonner')
const { AgentCommandHome } = await import('./AgentCommandHome')

let path = ''
function Page() {
  const location = useLocation()
  path = location.pathname + location.search
  return location.pathname === '/home' ? createElement(AgentCommandHome) : null
}

let page: Awaited<ReturnType<typeof mountTree>>

beforeEach(async () => {
  await resetServer()
  page = await mountTree(createElement(Page), '/home')
})
afterEach(async () => {
  for (const each of toast.getToasts()) toast.dismiss(each.id)
  await page.unmount()
})

const box = () => {
  const element = document.querySelector('textarea') as HTMLTextAreaElement
  const key = Object.keys(element).find((each) =>
    each.startsWith('__reactProps$'),
  )
  return (
    element as unknown as Record<
      string,
      {
        value: string
        readOnly: boolean
        onChange: (event: unknown) => void
        onKeyDown: (event: unknown) => void
      }
    >
  )[key ?? '']
}

async function send(text: string) {
  await page.run(() => box().onChange({ currentTarget: { value: text } }))
  await page.run(() =>
    box().onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() {} }),
  )
}

it('keeps the message and says so when the server does not answer', async () => {
  saveDefault = () => Promise.reject(new TypeError('Failed to fetch'))
  await send('my important long task')
  expect(path).toBe('/home')
  expect(box().value).toBe('my important long task')
  expect(box().readOnly).toBe(false)
  expect(toast.getToasts()).toHaveLength(1)

  // The same text goes out once the server is back.
  saveDefault = () => Promise.resolve()
  await page.run(() =>
    box().onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() {} }),
  )
  expect(path).toStartWith('/home/chat?handoff=')
  expect(path).not.toContain('my+important')
  const handoff = new URLSearchParams(path.split('?')[1] ?? '').get('handoff')
  expect(consumePendingHomeMessage(handoff)?.text).toBe(
    'my important long task',
  )
})

it('keeps the message in the box, once, while the server hangs', async () => {
  let answer = () => {}
  let saves = 0
  saveDefault = () => {
    saves += 1
    return new Promise((resolve) => {
      answer = resolve
    })
  }
  await send('my important long task')
  await page.run(() =>
    box().onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() {} }),
  )
  expect(box().value).toBe('my important long task')
  expect(box().readOnly).toBe(true)
  expect(saves).toBe(1)
  await page.run(() => answer())
  expect(path).toStartWith('/home/chat?handoff=')
  expect(path).not.toContain('my+important')
  const handoff = new URLSearchParams(path.split('?')[1] ?? '').get('handoff')
  expect(consumePendingHomeMessage(handoff)?.text).toBe(
    'my important long task',
  )
})

it('sends a suggestion once when it is clicked twice quickly', async () => {
  let answer = () => {}
  let saves = 0
  saveDefault = () => {
    saves += 1
    return new Promise((resolve) => {
      answer = resolve
    })
  }
  const suggestion = [...document.querySelectorAll('button')].find(
    (each) => each.textContent === 'Compare these 3 laptops',
  )
  await page.run(() => {
    suggestion?.dispatchEvent(new window.Event('click', { bubbles: true }))
    suggestion?.dispatchEvent(new window.Event('click', { bubbles: true }))
  })
  expect(saves).toBe(1)
  await page.run(() => answer())
  expect(path).toStartWith('/home/chat?handoff=')
  expect(path).not.toContain('Compare')
  const handoff = new URLSearchParams(path.split('?')[1] ?? '').get('handoff')
  expect(consumePendingHomeMessage(handoff)?.text).toBe(
    'Compare the laptops in my open tabs in a table: price, CPU, RAM, battery life and weight. Then tell me which one to buy.',
  )
})

it('pastes text from a clipboard that also holds a picture', async () => {
  let prevented = 0
  const element = document.querySelector('textarea') as HTMLTextAreaElement
  const key = Object.keys(element).find((each) =>
    each.startsWith('__reactProps$'),
  )
  const props = (
    element as unknown as Record<string, { onPaste: (event: unknown) => void }>
  )[key ?? '']
  await page.run(() =>
    props?.onPaste({
      clipboardData: {
        items: [
          {
            kind: 'file',
            getAsFile: () =>
              new File(['png'], 'image.png', { type: 'image/png' }),
          },
        ],
        getData: (type: string) => (type === 'text/plain' ? 'a\tb' : ''),
      },
      preventDefault: () => {
        prevented += 1
      },
    }),
  )
  expect(prevented).toBe(0)
  expect(document.body.textContent).not.toContain('Attachments are not')
})

it('lets dropped text reach the box and keeps link drops from navigating', async () => {
  let prevented = 0
  const element = document.querySelector('textarea') as HTMLTextAreaElement
  const section = element.closest('section') as HTMLElement
  const sectionKey = Object.keys(section).find((each) =>
    each.startsWith('__reactProps$'),
  )
  const props = (
    section as unknown as Record<string, { onDrop: (event: unknown) => void }>
  )[sectionKey ?? '']
  await page.run(() =>
    props?.onDrop({
      target: element,
      dataTransfer: { files: [], types: ['text/plain'] },
      preventDefault: () => {
        prevented += 1
      },
    }),
  )
  expect(prevented).toBe(0)
  await page.run(() =>
    props?.onDrop({
      target: element,
      dataTransfer: { files: [], types: ['text/uri-list'] },
      preventDefault: () => {
        prevented += 1
      },
    }),
  )
  expect(prevented).toBe(1)
})
