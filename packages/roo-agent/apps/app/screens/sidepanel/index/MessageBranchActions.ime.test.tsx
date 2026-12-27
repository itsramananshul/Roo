/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, expect, it, mock } from 'bun:test'
import { parseHTML } from 'linkedom'
import type { ReactNode } from 'react'

const dom = parseHTML('<!doctype html><html><body></body></html>')
Object.assign(globalThis, {
  window: Object.assign(dom.window, { event: undefined }),
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  Node: dom.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
})

const contents: Array<Record<string, unknown>> = []
const Wrap = ({ children }: { children?: unknown }) => children ?? null
mock.module('@/components/ui/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: unknown }) =>
    open === false ? null : children,
  DialogContent: ({
    children,
    ...props
  }: {
    children?: unknown
    className?: string
  }) => {
    contents.push(props)
    return children
  },
  DialogDescription: Wrap,
  DialogFooter: Wrap,
  DialogHeader: Wrap,
  DialogTitle: Wrap,
}))
mock.module('@/components/ai-elements/message', () => ({
  MessageActions: ({ children }: { children?: ReactNode }) => children,
  MessageAction: ({
    children,
    label,
    onClick,
  }: {
    children?: ReactNode
    label?: string
    onClick?: () => void
  }) => createElement('button', { type: 'button', onClick }, label, children),
}))
mock.module('@/modules/chat/chat-session-context', () => ({
  useChatIsWorking: () => false,
  useLatestChatSession: () => ({
    current: {
      branchFromMessage: async () => true,
      editAndResend: async () => true,
    },
  }),
}))

const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { UserMessageActions } = await import('./MessageBranchActions')

afterEach(() => {
  document.body.replaceChildren()
  contents.length = 0
})

it('keeps the edit dialog open on Escape while composing a word', async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () =>
    root.render(
      createElement(UserMessageActions, {
        message: {
          id: 'm1',
          role: 'user',
          parts: [{ type: 'text', text: 'hello there' }],
        } as never,
      }),
    ),
  )
  const edit = [...document.querySelectorAll('button')].find((button) =>
    button.textContent?.includes('Edit and resend'),
  ) as HTMLButtonElement
  expect(edit).toBeDefined()
  await act(async () => edit.click())

  const onEscapeKeyDown = contents.at(-1)?.onEscapeKeyDown as
    | ((event: unknown) => void)
    | undefined
  if (!onEscapeKeyDown) throw new Error('No escape handler')
  const composingPrevent = mock(() => {})
  onEscapeKeyDown({
    isComposing: true,
    keyCode: 229,
    preventDefault: composingPrevent,
  })
  expect(composingPrevent).toHaveBeenCalled()

  const normalPrevent = mock(() => {})
  onEscapeKeyDown({
    isComposing: false,
    keyCode: 27,
    preventDefault: normalPrevent,
  })
  expect(normalPrevent).not.toHaveBeenCalled()
  await act(async () => root.unmount())
})
