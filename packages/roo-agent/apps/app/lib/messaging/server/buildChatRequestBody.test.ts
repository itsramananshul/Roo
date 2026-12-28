import { describe, expect, it } from 'bun:test'
import type { LlmProviderConfig } from '@/lib/llm-providers/types'
import { buildChatRequestBody } from './buildChatRequestBody'

const provider: LlmProviderConfig = {
  id: 'openai-1',
  type: 'openai',
  name: 'OpenAI',
  modelId: 'gpt-5',
  supportsImages: true,
  contextWindow: 200000,
  temperature: 0,
  createdAt: 0,
  updatedAt: 0,
}

describe('buildChatRequestBody', () => {
  it('creates an explicit Roo target', () => {
    const body = buildChatRequestBody({
      conversationId: '6ff46e3b-e45a-40a4-9157-ca520e800f43',
      provider: { ...provider, id: 'provider-1' },
    })

    expect(body.target).toEqual({
      type: 'browseros',
      providerId: 'provider-1',
    })
  })

  // The provider is named and nothing more. Its model, endpoint and
  // credentials are resolved from the id server side, so an api key and an aws
  // secret no longer cross the wire on every message.
  it('sends no provider configuration or credentials', () => {
    const body = buildChatRequestBody({
      conversationId: '6ff46e3b-e45a-40a4-9157-ca520e800f43',
      provider: {
        ...provider,
        id: 'bedrock-1',
        type: 'bedrock',
        apiKey: 'sk-secret',
        accessKeyId: 'AKIA',
        secretAccessKey: 'aws-secret',
        sessionToken: 'token',
        baseUrl: 'https://example.com',
      },
    })

    for (const field of [
      'apiKey',
      'accessKeyId',
      'secretAccessKey',
      'sessionToken',
      'baseUrl',
      'model',
      'provider',
      'providerId',
      'providerType',
      'providerName',
      'temperature',
      'contextWindowSize',
      'region',
      'resourceName',
    ]) {
      expect(field in body).toBe(false)
    }
    expect(JSON.stringify(body)).not.toContain('aws-secret')
    expect(JSON.stringify(body)).not.toContain('sk-secret')
  })

  it('preserves browser context and chat metadata', () => {
    const body = buildChatRequestBody({
      conversationId: '6ff46e3b-e45a-40a4-9157-ca520e800f43',
      provider,
      browserContext: {
        windowId: 2,
        activeTab: { id: 10, url: 'https://amazon.com', title: 'Amazon' },
        enabledMcpServers: ['slack'],
      },
      userSystemPrompt: 'Stay in the current tab.',
      declinedApps: ['gmail'],
    })

    expect(body.browserContext).toMatchObject({
      windowId: 2,
      activeTab: { id: 10, url: 'https://amazon.com' },
      enabledMcpServers: ['slack'],
    })
    expect(body.userSystemPrompt).toBe('Stay in the current tab.')
    expect(body.declinedApps).toEqual(['gmail'])
  })

  it('sends no chat/agent mode: every turn runs the single unified mode', () => {
    const body = buildChatRequestBody({
      conversationId: '6ff46e3b-e45a-40a4-9157-ca520e800f43',
      provider,
      accessMode: 'auto',
    })

    expect('mode' in body).toBe(false)
    expect(body.accessMode).toBe('auto')
  })

  // Azure forces reasoning on a model confirmed to reason, and a deployment of
  // gpt-4o refuses it. A deployment name the catalogue lacks confirms nothing.
  it('sends the reply length the catalogue knows for the model', () => {
    const known = buildChatRequestBody({
      conversationId: '6ff46e3b-e45a-40a4-9157-ca520e800f43',
      provider: { ...provider, type: 'openai', modelId: 'gpt-5' },
    })
    expect(typeof known.maxOutputTokens).toBe('number')
    const unknown = buildChatRequestBody({
      conversationId: '6ff46e3b-e45a-40a4-9157-ca520e800f43',
      provider: { ...provider, type: 'anthropic', modelId: 'not-in-catalogue' },
    })
    expect('maxOutputTokens' in unknown).toBe(false)
  })

  it('says a model reasons only when the catalogue does', () => {
    const answer = (modelId: string) =>
      buildChatRequestBody({
        conversationId: '6ff46e3b-e45a-40a4-9157-ca520e800f43',
        provider: { ...provider, type: 'azure', modelId },
      }).supportsReasoning

    expect(answer('gpt-5')).toBe(true)
    expect(answer('phi-4')).toBe(false)
    expect(answer('gpt-4o')).toBeUndefined()
    expect(answer('my-deployment')).toBeUndefined()
  })
})
