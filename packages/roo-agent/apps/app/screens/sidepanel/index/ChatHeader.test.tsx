/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it, mock } from 'bun:test'
import { createElement, type FC, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'

const nothing: FC = () => null
mock.module('@/components/updates/UpdateAvailableBadge', () => ({
  UpdateAvailableBadge: nothing,
}))
mock.module('@/components/chat/ChatProviderSelector', () => ({
  ChatProviderSelector: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
}))
mock.module('./ChatModelSelector', () => ({ ChatModelSelector: nothing }))
mock.module('./ChatSearchDialog', () => ({ ChatSearchButton: nothing }))
mock.module('./HeaderOverflowMenu', () => ({
  HeaderOverflowMenu: nothing,
}))

const { ChatHeader } = await import('./ChatHeader')

function render(path: string) {
  return renderToStaticMarkup(
    createElement(
      MemoryRouter,
      { initialEntries: [path] },
      createElement(ChatHeader, {
        selectedProvider: null,
        providers: [],
        onSelectProvider: () => {},
        onNewConversation: () => {},
        hasMessages: true,
      }),
    ),
  )
}

describe('the history button in the panel header', () => {
  it('leads back to the open chat from the history page', () => {
    const html = render('/history')
    expect(html).toContain('href="/"')
    expect(html).toContain('title="Back to chat"')
    // Starting a new chat from here still takes one click.
    expect(html).toContain('title="New conversation in this tab"')
  })

  it('leads to history from the chat', () => {
    const html = render('/')
    expect(html).toContain('href="/history"')
    expect(html).toContain('title="Chat history"')
  })
})
