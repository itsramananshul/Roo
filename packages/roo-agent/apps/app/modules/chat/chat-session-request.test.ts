import { describe, expect, it } from 'bun:test'
import type { LlmProviderConfig } from '@/lib/llm-providers/types'
import {
  buildSidepanelPreparedSendMessagesRequest,
  buildSidepanelWarmRequest,
  prepareSidepanelSendMessagesRequest,
} from './chat-session-request'
import type { SidepanelChatTarget } from './sidepanel-chat-targets'

const conversationId = '00000000-0000-4000-8000-000000000001'

describe('chat request preparation', () => {
  it('sends Roo providers to the unified chat endpoint', () => {
    const request = buildSidepanelPreparedSendMessagesRequest({
      agentServerUrl: 'http://127.0.0.1:5151',
      target: llmTarget,
      fallbackProvider,
      message: 'Summarize this page',
      ...commonRequestInput(),
    })

    expect(request.api).toBe('http://127.0.0.1:5151/chat')
    expect(request.body).toMatchObject({
      target: { type: 'browseros', providerId: 'openai-1' },
      message: 'Summarize this page',
    })
    // The provider is named, not described: its configuration is resolved
    // from the id on the server.
    expect('provider' in request.body).toBe(false)
  })

  it('sends ACP agents to the same endpoint without provider fields', () => {
    const request = buildSidepanelPreparedSendMessagesRequest({
      agentServerUrl: 'http://127.0.0.1:5151',
      target: acpTarget,
      fallbackProvider,
      message: 'Inspect the current tab',
      attachments: [
        {
          mediaType: 'image/png',
          data: 'data:image/png;base64,Zm9v',
        },
      ],
      ...commonRequestInput(),
      messageId: 'panel-1',
    })

    expect(request.api).toBe('http://127.0.0.1:5151/chat')
    expect(request.body).toEqual({
      target: { type: 'codex', agentId: acpTarget.agentId },
      conversationId,
      message: 'Inspect the current tab',
      accessMode: 'full',
      memoryEnabled: true,
      modelId: 'gpt-5.5',
      browserContext: commonRequestInput().browserContext,
      userSystemPrompt: 'Be concise',
      userWorkingDir: '/tmp/work',
      supportsImages: undefined,
      previousConversation: commonRequestInput().previousConversation,
      persist: undefined,
      retry: undefined,
      messageId: 'panel-1',
      declinedApps: ['gmail'],
      selectedText: 'selected text',
      selectedTextSource: commonRequestInput().selectedTextSource,
      attachments: [
        {
          mediaType: 'image/png',
          data: 'data:image/png;base64,Zm9v',
        },
      ],
    })
    expect('provider' in request.body).toBe(false)
  })

  it('tells the server not to save an incognito chat, for both target kinds', () => {
    for (const target of [llmTarget, acpTarget]) {
      const request = buildSidepanelPreparedSendMessagesRequest({
        agentServerUrl: 'http://127.0.0.1:5151',
        target,
        fallbackProvider,
        ...commonRequestInput(),
        persist: false,
      })
      expect(request.body).toMatchObject({ persist: false })
    }
  })

  it('warms an incognito chat as one that must not be saved', () => {
    const request = buildSidepanelWarmRequest({
      agentServerUrl: 'http://127.0.0.1:5151',
      conversationId,
      target: acpTarget,
      accessMode: 'full',
      browserContext: commonRequestInput().browserContext,
      persist: false,
    })
    expect(request?.body).toMatchObject({ persist: false })
  })

  it('marks a retried message, for both target kinds', () => {
    for (const target of [llmTarget, acpTarget]) {
      const request = buildSidepanelPreparedSendMessagesRequest({
        agentServerUrl: 'http://127.0.0.1:5151',
        target,
        fallbackProvider,
        ...commonRequestInput(),
        retry: true,
      })
      expect(request.body).toMatchObject({ retry: true })
    }
  })

  it('carries the chosen access mode for both target kinds', () => {
    const llm = buildSidepanelPreparedSendMessagesRequest({
      agentServerUrl: 'http://127.0.0.1:5151',
      target: llmTarget,
      fallbackProvider,
      ...commonRequestInput(),
      accessMode: 'manual',
    })
    expect(llm.body).toMatchObject({ accessMode: 'manual' })

    const acp = buildSidepanelPreparedSendMessagesRequest({
      agentServerUrl: 'http://127.0.0.1:5151',
      target: acpTarget,
      fallbackProvider,
      ...commonRequestInput(),
      accessMode: 'auto',
    })
    expect(acp.body).toMatchObject({ accessMode: 'auto' })
  })

  it('carries the per-conversation memory switch for both target kinds', () => {
    const llm = buildSidepanelPreparedSendMessagesRequest({
      agentServerUrl: 'http://127.0.0.1:5151',
      target: llmTarget,
      fallbackProvider,
      ...commonRequestInput(),
      memoryEnabled: false,
    })
    expect(llm.body).toMatchObject({ memoryEnabled: false })

    const acp = buildSidepanelPreparedSendMessagesRequest({
      agentServerUrl: 'http://127.0.0.1:5151',
      target: acpTarget,
      fallbackProvider,
      ...commonRequestInput(),
      memoryEnabled: false,
    })
    expect(acp.body).toMatchObject({ memoryEnabled: false })
  })

  it('lets a conversation override the agent default model', () => {
    const request = buildSidepanelPreparedSendMessagesRequest({
      agentServerUrl: 'http://127.0.0.1:5151',
      target: acpTarget,
      fallbackProvider,
      acpModelIdOverride: 'gpt-6',
      ...commonRequestInput(),
    })
    expect(request.body).toMatchObject({ modelId: 'gpt-6' })
  })

  it('names no provider when nothing is connected', () => {
    // Undefined rather than a fabricated built-in provider. Naming one the
    // user never configured would run the turn on credentials they did not
    // choose; naming none lets the server answer that none is selected.
    const request = buildSidepanelPreparedSendMessagesRequest({
      agentServerUrl: 'http://127.0.0.1:5151',
      target: undefined,
      fallbackProvider: undefined,
      message: 'Summarize this page',
      ...commonRequestInput(),
    })

    expect(request.body).toMatchObject({
      target: { type: 'browseros', providerId: undefined },
    })
  })

  it('resolves the server URL for every send', async () => {
    let port = 9200
    const resolveAgentServerUrl = async () => `http://127.0.0.1:${port++}`

    const first = await prepareSidepanelSendMessagesRequest({
      resolveAgentServerUrl,
      target: llmTarget,
      fallbackProvider,
      ...commonRequestInput(),
    })
    const second = await prepareSidepanelSendMessagesRequest({
      resolveAgentServerUrl,
      target: llmTarget,
      fallbackProvider,
      ...commonRequestInput(),
    })

    expect(first.api).toBe('http://127.0.0.1:9200/chat')
    expect(second.api).toBe('http://127.0.0.1:9201/chat')
  })
})

function commonRequestInput() {
  return {
    conversationId,
    accessMode: 'full' as const,
    memoryEnabled: true,
    browserContext: {
      activeTab: { id: 10, url: 'https://example.com', title: 'Example' },
      enabledMcpServers: ['slack'],
    },
    userSystemPrompt: 'Be concise',
    userWorkingDir: '/tmp/work',
    previousConversation: [
      { role: 'assistant' as const, content: 'Prior answer' },
    ],
    declinedApps: ['gmail'],
    selectedText: 'selected text',
    selectedTextSource: {
      url: 'https://example.com',
      title: 'Example',
    },
  }
}

const fallbackProvider: LlmProviderConfig = {
  id: 'openai-1',
  type: 'openai',
  name: 'OpenAI',
  modelId: 'gpt-5',
  supportsImages: true,
  contextWindow: 200000,
  temperature: 0.2,
  createdAt: 1,
  updatedAt: 1,
}

const llmTarget: SidepanelChatTarget = {
  kind: 'llm',
  id: fallbackProvider.id,
  name: fallbackProvider.name,
  type: fallbackProvider.type,
  provider: fallbackProvider,
}

const acpTarget: Extract<SidepanelChatTarget, { kind: 'acp' }> = {
  kind: 'acp',
  id: '00000000-0000-4000-8000-000000000002',
  name: 'Review bot',
  type: 'acp',
  agentId: '00000000-0000-4000-8000-000000000002',
  agentType: 'codex',
  adapterName: 'Codex',
  modelId: 'gpt-5.5',
  modelLabel: 'GPT-5.5',
  reasoningEffort: 'medium',
}
