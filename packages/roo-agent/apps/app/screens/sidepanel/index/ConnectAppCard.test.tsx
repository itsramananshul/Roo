import { describe, expect, it, mock } from 'bun:test'
import { parseHTML } from 'linkedom'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

mock.module('sonner', () => ({
  toast: { success: () => {}, error: () => {} },
}))
mock.module('@/components/mcp/ApiKeyDialog', () => ({
  ApiKeyDialog: () => null,
}))
mock.module('@/lib/declined-apps/storage', () => ({
  declinedAppsStorage: {
    getValue: async () => [],
    setValue: async () => {},
  },
}))
mock.module('@/lib/mcp/mcpServerStorage', () => ({
  useMcpServers: () => ({ addServer: () => {} }),
}))
mock.module('@/modules/chat/chat-session-context', () => ({
  useChatSessionContext: () => ({
    sendMessage: () => {},
    steerMessage: () => false,
    status: 'ready',
  }),
}))
mock.module('@/modules/mcp/add-managed-server.hooks', () => ({
  useAddManagedServer: () => ({ trigger: async () => ({}) }),
}))
mock.module('@/modules/mcp/submit-api-key.hooks', () => ({
  useSubmitApiKey: () => ({ trigger: async () => ({}), isMutating: false }),
}))

const { ConnectAppCard } = await import('./ConnectAppCard')
const { ScheduleSuggestionCard } = await import('./ScheduleSuggestionCard')

function mount(element: ReturnType<typeof createElement>) {
  const html = renderToStaticMarkup(element)
  return parseHTML(`<!doctype html><html><body>${html}</body></html>`).document
}

function expectWrappingButtons(document: Document) {
  const buttons = [...document.querySelectorAll('button')].filter(
    (button) => !button.classList.contains('absolute'),
  )
  expect(buttons.length).toBeGreaterThan(1)
  for (const button of buttons) {
    expect(button.classList.contains('whitespace-normal')).toBe(true)
    expect(button.classList.contains('h-auto')).toBe(true)
    expect(button.classList.contains('min-h-8')).toBe(true)
    expect(button.classList.contains('py-1.5')).toBe(true)
    expect(button.classList.contains('max-w-full')).toBe(true)
  }
  expect(buttons[0]?.parentElement?.classList.contains('flex-wrap')).toBe(true)
}

describe('cards with a choice in a narrow panel', () => {
  it('wraps the connect buttons and their words', () => {
    const document = mount(
      createElement(ConnectAppCard, {
        data: {
          type: 'app_connection',
          appName: 'Google Calendar',
          reason: 'See your week',
        },
        isLastMessage: true,
      }),
    )
    expectWrappingButtons(document)
  })

  it('wraps the schedule buttons and their words', () => {
    const document = mount(
      createElement(ScheduleSuggestionCard, {
        data: {
          type: 'schedule_suggestion',
          suggestedName: 'Weekly report',
          scheduleType: 'daily',
          scheduleTime: '09:00',
          query: 'check the report',
        },
        isLastMessage: true,
      }),
    )
    expectWrappingButtons(document)
  })
})
