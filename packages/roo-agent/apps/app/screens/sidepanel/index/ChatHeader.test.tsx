import { describe, expect, it, mock } from 'bun:test'
import { parseHTML } from 'linkedom'
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Provider } from '@/components/chat/chatComponentTypes'

let pathname = '/'
mock.module('react-router', () => ({
  Link: ({ children, to, ...props }: { children?: ReactNode; to: string }) =>
    createElement('a', { href: to, ...props }, children),
  useLocation: () => ({ pathname }),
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
mock.module('./ChatModelSelector', () => ({
  ChatModelSelector: () => createElement('button', { type: 'button' }, 'Opus'),
}))
mock.module('@/lib/llm-providers/providerIcons', () => ({
  ProviderIcon: () => null,
}))

type ChatHeaderProps = import('./ChatHeader').ChatHeaderProps
const { ChatHeader } = await import('./ChatHeader')

const provider: Provider = {
  id: 'p1',
  name: 'OpenRouter work account (company card)',
  type: 'openai',
  kind: 'llm',
}

function render(props: Partial<ChatHeaderProps> = {}, path = '/') {
  pathname = path
  return renderToStaticMarkup(
    createElement(ChatHeader, {
      selectedProvider: provider,
      providers: [provider],
      onSelectProvider: () => {},
      onNewConversation: () => {},
      hasMessages: true,
      ...props,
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
    const update = left?.nextElementSibling
    const right = update?.nextElementSibling
    expect(classes(header)).toContain('flex-wrap')
    expect(classes(header)).toContain('gap-y-1.5')
    expect(classes(left)).toContain('min-w-[6.5rem]')
    // Update stands by itself, so it can stay beside the name while the round
    // buttons keep together on the line below.
    expect(update?.textContent).toBe('Update')
    expect(classes(right)).toContain('ml-auto')
    expect(classes(right)).toContain('shrink-0')
    expect(classes(right)).not.toContain('flex-wrap')
    expect(html).toContain(provider.name)
  })

  it('keeps room for both the agent and the model name', () => {
    const html = render({
      acpModel: { agentId: 'a1', onModelChange: () => {} },
    })
    const left = parseHTML(
      `<!doctype html><html><body>${html}</body></html>`,
    ).document.querySelector('header > div')
    expect(left?.textContent).toContain('Opus')
    // No more than the 190 px a 360 px panel has without an update, or that
    // header would get a second line at 100% too.
    expect(classes(left)).toContain('min-w-[min(100%,11.75rem)]')
    expect(classes(left)).toContain(
      'group-has-[[data-update-badge]]/header:min-w-[min(100%,18rem)]',
    )
    expect(classes(left)).not.toContain('min-w-[6.5rem]')
  })
})

describe('the history button in the panel header', () => {
  it('leads back to the open chat from the history page', () => {
    const html = render({}, '/history')
    expect(html).toContain('href="/"')
    expect(html).toContain('title="Back to chat"')
    // Starting a new chat from here still takes one click.
    expect(html).toContain('title="New conversation in this tab"')
  })

  it('leads to history from the chat', () => {
    const html = render()
    expect(html).toContain('href="/history"')
    expect(html).toContain('title="Chat history"')
  })
})
