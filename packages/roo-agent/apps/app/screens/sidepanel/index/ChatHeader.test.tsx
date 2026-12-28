import { describe, expect, it, mock } from 'bun:test'
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Provider } from '@/components/chat/chatComponentTypes'

mock.module('react-router', () => ({
  Link: ({ children, ...props }: { children?: ReactNode }) =>
    createElement('a', props, children),
  useLocation: () => ({ pathname: '/' }),
  useNavigate: () => () => {},
}))
mock.module('@/components/chat/ChatProviderSelector', () => ({
  ChatProviderSelector: ({ children }: { children?: ReactNode }) => children,
}))
mock.module('@/components/updates/UpdateAvailableBadge', () => ({
  UpdateAvailableBadge: () => createElement('a', null, 'Update'),
}))
mock.module('./ChatSearchDialog', () => ({ ChatSearchButton: () => null }))
mock.module('./HeaderOverflowMenu', () => ({
  HeaderOverflowMenu: () => null,
}))
mock.module('./ChatModelSelector', () => ({ ChatModelSelector: () => null }))
mock.module('@/lib/llm-providers/providerIcons', () => ({
  ProviderIcon: () => null,
}))

const { ChatHeader } = await import('./ChatHeader')

const provider: Provider = {
  id: 'p1',
  name: 'OpenRouter work account (company card)',
  type: 'openai',
  kind: 'llm',
}

function render() {
  return renderToStaticMarkup(
    createElement(ChatHeader, {
      selectedProvider: provider,
      providers: [provider],
      onSelectProvider: () => {},
      onNewConversation: () => {},
      hasMessages: true,
    }),
  )
}

describe('ChatHeader', () => {
  // At 200% zoom the panel is about 200 CSS px wide: the two groups have to
  // stack instead of drawing the buttons over the provider name.
  it('lets the header groups wrap in a very narrow panel', () => {
    const html = render()
    expect(html).toContain('max-[280px]:flex-wrap')
    expect(html).toContain('max-[280px]:min-w-[6.5rem]')
    expect(html).toContain('max-[280px]:ml-auto')
    expect(html).toContain(provider.name)
  })
})
