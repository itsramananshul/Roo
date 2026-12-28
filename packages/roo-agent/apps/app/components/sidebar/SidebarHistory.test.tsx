/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { parseHTML } from 'linkedom'

const dom = parseHTML('<!doctype html><html><body></body></html>')
Object.assign(globalThis, {
  window: Object.assign(dom.window, { event: undefined }),
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  HTMLInputElement: dom.HTMLInputElement,
  HTMLIFrameElement: dom.HTMLIFrameElement ?? class {},
  Node: dom.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
})

const chat = (id: string, lastUserMessage: string) => ({
  id,
  lastUserMessage,
  lastMessagedAt: Date.now(),
})
const listed = [chat('trip', 'thanks'), chat('other', 'Lisbon weather')]
let asked: string[] = []
mock.module('@/modules/conversations/conversations.hooks', () => ({
  useServerConversations: () => ({ data: listed, refetch: () => {} }),
  useServerConversationSearch: (query: string) => {
    if (query && asked.at(-1) !== query) asked.push(query)
    // The deleted chat is no longer in the list, but still in this answer.
    return query === 'lisbon'
      ? { data: [chat('trip', 'thanks'), chat('deleted', 'gone')] }
      : { isPending: true }
  },
}))
mock.module('@/modules/conversations/active-conversation-context', () => ({
  useActiveConversation: () => ({ id: null }),
}))
mock.module('@/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children: unknown }) => children,
  TooltipTrigger: ({ children }: { children: unknown }) => children,
  TooltipContent: () => null,
}))

const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { MemoryRouter } = await import('react-router')
const { SidebarHistory } = await import('./SidebarHistory')

let root: ReturnType<typeof createRoot>
let container: HTMLElement

beforeEach(async () => {
  asked = []
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () =>
    root.render(
      createElement(
        MemoryRouter,
        null,
        createElement(SidebarHistory, { expanded: true }),
      ),
    ),
  )
  await act(async () => container.querySelector('button')?.click())
})

afterEach(async () => {
  await act(async () => root.unmount())
  document.body.replaceChildren()
})

const type = async (text: string) => {
  const field = container.querySelector('input') as HTMLInputElement
  const propsKey = Object.keys(field).find((key) =>
    key.startsWith('__reactProps'),
  ) as keyof typeof field
  const props = field[propsKey] as unknown as {
    onChange: (event: unknown) => void
  }
  await act(async () => props.onChange({ target: { value: text } }))
}
const rows = () =>
  [...container.querySelectorAll('a')].map((link) => link.getAttribute('title'))

describe('searching the history in the sidebar', () => {
  it('shows titles at once and asks the server once typing pauses', async () => {
    for (const text of ['l', 'lis', 'lisbon']) await type(text)
    expect(rows()).toEqual(['Lisbon weather'])
    expect(asked).toEqual([])

    await act(() => new Promise<void>((done) => setTimeout(done, 300)))
    expect(asked).toEqual(['lisbon'])
    expect(rows().sort()).toEqual(['Lisbon weather', 'thanks'])
  })
})
