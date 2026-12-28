import { describe, expect, it, mock } from 'bun:test'
import { parseHTML } from 'linkedom'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

mock.module('sonner', () => ({
  toast: {
    error: () => {},
    success: () => {},
    info: () => {},
  },
}))
mock.module('@/components/agents/ScanRefreshButton', () => ({
  ScanRefreshButton: () => null,
}))
mock.module('@/lib/llm-providers/testProvider', () => ({
  testProvider: async () => ({ success: true, message: '' }),
}))
mock.module('@/modules/browser/agent-server-url.hooks', () => ({
  useAgentServerUrl: () => ({ baseUrl: null }),
}))
mock.module('@/modules/llm-providers/llm-providers.hooks', () => ({
  useLlmProviders: () => ({
    providers: [
      {
        id: 'p1',
        name: 'OpenRouter work account (company card)',
        type: 'openai',
        modelId: 'model',
      },
    ],
    storedDefaultTargetId: 'p1',
    saveProvider: async () => {},
    setDefaultProvider: () => {},
    deleteProvider: async () => {},
    isUnavailable: false,
  }),
}))
mock.module('./coding-agents.hooks', () => ({
  useCodingAgents: () => ({
    agents: [],
    deletingAgentId: null,
    handleDelete: () => {},
  }),
}))
mock.module('./default-chat-target.hooks', () => ({
  useDefaultChatTarget: () => ({
    effectiveTarget: { kind: 'llm', id: 'p1' },
    selectProvider: () => {},
    selectAgent: () => {},
  }),
}))
mock.module('./add-provider.hooks', () => ({
  AddProviderDialogs: () => null,
  useAddProvider: () => ({
    oauthFlows: {},
    openProviderForm: () => {},
    openCustomAgentEditor: () => {},
    onCreateAgent: () => {},
    onCreateCustomAgent: () => {},
    onUseTemplate: () => {},
  }),
}))
mock.module('./AddProviderSection', () => ({
  AddProviderSection: () => null,
}))
mock.module('./ConfiguredTargetsList', () => ({
  ConfiguredTargetsList: () => null,
}))
mock.module('./NewProviderDialog', () => ({
  NewProviderDialog: () => null,
}))

const { RooAiPane } = await import('./RooAiPane')

describe('RooAiPane', () => {
  // In a 250 CSS px wide window the Add button must wrap under the heading
  // instead of leaving the page.
  it('lets the providers heading row wrap', () => {
    const html = renderToStaticMarkup(createElement(RooAiPane))
    const document = parseHTML(
      `<!doctype html><html><body>${html}</body></html>`,
    ).document
    const heading = [...document.querySelectorAll('h3')].find((node) =>
      node.textContent?.includes('Your providers'),
    )
    const row = heading?.parentElement
    expect(row?.getAttribute('class')).toContain('flex-wrap')
    expect(row?.textContent).toContain('Add')
  })
})
