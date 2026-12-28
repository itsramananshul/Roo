import { describe, expect, it, mock } from 'bun:test'
import { parseHTML } from 'linkedom'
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

const classes = (element: Element | null | undefined) =>
  (element?.getAttribute('class') ?? '').split(/\s+/)

describe('ChatHeader', () => {
  // With an update waiting the right-hand buttons take too much room for the
  // provider pill to keep a readable name at 110-150% zoom. The groups wrap
  // only when both cannot fit, so at 100% the row is unchanged.
  it('lets the right-hand buttons wrap instead of squeezing the provider name', () => {
    const html = render()
    const document = parseHTML(
      `<!doctype html><html><body>${html}</body></html>`,
    ).document
    const header = document.querySelector('header')
    const left = header?.querySelector('div')
    const right = left?.nextElementSibling
    expect(classes(header)).toContain('flex-wrap')
    expect(classes(header)).toContain('gap-y-1.5')
    expect(classes(left)).toContain('min-w-[6.5rem]')
    expect(classes(right)).toContain('ml-auto')
    expect(classes(right)).toContain('flex-wrap')
    expect(html).not.toContain('max-[280px]')
    expect(html).toContain(provider.name)
  })
})
