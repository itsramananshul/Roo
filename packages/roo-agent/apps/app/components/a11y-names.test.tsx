import { expect, it, mock } from 'bun:test'
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

mock.module('use-stick-to-bottom', () => ({
  StickToBottom: ({ children }: { children?: ReactNode }) => children ?? null,
  useStickToBottomContext: () => ({
    isAtBottom: false,
    scrollToBottom: () => {},
  }),
}))
mock.module('@/components/ui/popover', () => ({
  Popover: ({ children }: { children?: ReactNode }) => children ?? null,
  PopoverTrigger: ({ children }: { children?: ReactNode }) => children ?? null,
  PopoverContent: ({
    children,
    ...props
  }: {
    children?: ReactNode
    className?: string
  }) => createElement('div', props, children),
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
mock.module('@/lib/llm-providers/providerIcons', () => ({
  ProviderIcon: () => null,
}))
mock.module('@/components/agents/agent-brand-marks', () => ({
  BRAND_MARKS: {},
}))
mock.module('@/hooks/use-mobile', () => ({ useIsMobile: () => true }))
mock.module('@/lib/rpc/RpcClientProvider', () => ({
  RpcClientProvider: ({ children }: { children?: ReactNode }) => children,
}))
mock.module('@/components/sidebar/SettingsSidebar', () => ({
  SettingsSidebar: () => null,
}))
mock.module('@/components/layout/RooBackdrop', () => ({
  RooBackdrop: () => null,
}))
mock.module('@/components/ui/sheet', () => ({
  Sheet: ({ children }: { children?: ReactNode }) => children ?? null,
  SheetContent: ({ children }: { children?: ReactNode }) => children ?? null,
  SheetTitle: ({ children }: { children?: ReactNode }) =>
    createElement('h2', { className: 'sr-only' }, children),
}))
mock.module('react-router', () => ({
  Outlet: () => null,
  useLocation: () => ({ pathname: '/settings/memory' }),
}))

const { ConversationScrollButton } = await import(
  '@/components/ai-elements/conversation'
)
const { SettingsSidebarLayout } = await import(
  '@/components/layout/SettingsSidebarLayout'
)
const { ChatProviderSelector } = await import(
  '@/components/chat/ChatProviderSelector'
)
const { Command, CommandInput } = await import('@/components/ui/command')

it('names the scroll-to-newest-message button', () => {
  const html = renderToStaticMarkup(createElement(ConversationScrollButton))
  expect(html).toContain('aria-label="Scroll to newest message"')
})

it('names the settings menu button and the sheet it opens', () => {
  const html = renderToStaticMarkup(createElement(SettingsSidebarLayout))
  expect(html).toContain('aria-label="Open settings menu"')
  expect(html).toMatch(/<h2 class="sr-only">Settings<\/h2>/)
})

it('names the provider menu and search boxes after their placeholder', () => {
  const selector = renderToStaticMarkup(
    createElement(
      ChatProviderSelector,
      {
        providers: [{ kind: 'llm', id: 'p1', name: 'OpenAI', type: 'openai' }],
        selectedProvider: null,
        onSelectProvider: () => {},
      },
      createElement('button', { type: 'button' }, 'Pick'),
    ),
  )
  expect(selector).toContain('role="dialog"')
  expect(selector).toContain('aria-label="Choose provider or agent"')
  expect(selector).toContain('aria-label="Search providers or agents..."')

  const list = renderToStaticMarkup(
    createElement(
      Command,
      null,
      createElement(CommandInput, { placeholder: 'Search apps...' }),
    ),
  )
  expect(list).toContain('aria-label="Search apps..."')
})
