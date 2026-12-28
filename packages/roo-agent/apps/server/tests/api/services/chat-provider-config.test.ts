import { describe, expect, it } from 'bun:test'
import {
  type ChatProviderLookup,
  hydrateChatProvider,
  scheduledAgentRequest,
} from '../../../src/api/services/chat-provider-config'
import { ChatRequestSchema, type RooChatRequest } from '../../../src/api/types'
import type { ProviderRow } from '../../../src/lib/db/schema'

function row(overrides: Partial<ProviderRow> = {}): ProviderRow {
  return {
    id: 'anthropic-1',
    kind: 'llm',
    type: 'anthropic',
    name: 'My Claude',
    modelId: 'claude-sonnet-4-6',
    reasoningEffort: null,
    isDefault: false,
    createdAt: 1,
    updatedAt: 2,
    baseUrl: null,
    headers: null,
    supportsImages: true,
    contextWindow: 200000,
    temperature: 0.2,
    apiKey: 'sk-stored',
    accessKeyId: null,
    secretAccessKey: null,
    sessionToken: null,
    resourceName: null,
    region: null,
    reasoningSummary: null,
    workingDirectory: null,
    customConfig: null,
    ...overrides,
  }
}

function lookup(rows: ProviderRow[] = []): ChatProviderLookup {
  return {
    get: async (id) => rows.find((r) => r.id === id) ?? null,
    getDefault: async () => rows.find((r) => r.isDefault) ?? null,
  }
}

function request(overrides: Record<string, unknown> = {}): RooChatRequest {
  return {
    conversationId: '00000000-0000-4000-8000-000000000001',
    message: 'hello',
    target: { type: 'browseros', providerId: undefined },
    ...overrides,
  } as RooChatRequest
}

describe('hydrateChatProvider', () => {
  it('hydrates stored header templates and replaces stale inline headers', async () => {
    const headers = { 'x-opencode-session': '{{conversationId}}' }
    const result = await hydrateChatProvider(
      request({ headers: { 'x-stale': 'value' } }),
      lookup([row({ isDefault: true, headers })]),
    )
    expect(result.ok && result.request.headers).toEqual(headers)
    const cleared = await hydrateChatProvider(
      request({ headers }),
      lookup([row({ isDefault: true, headers: null })]),
    )
    expect(cleared.ok && cleared.request.headers).toBeUndefined()
  })

  it('fills the configuration from a named provider', async () => {
    const result = await hydrateChatProvider(
      request({ target: { type: 'browseros', providerId: 'anthropic-1' } }),
      lookup([row()]),
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.request).toMatchObject({
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      apiKey: 'sk-stored',
      contextWindowSize: 200000,
    })
  })

  // The point of the change: a body carrying nothing but a message and a
  // conversation still resolves, because the server knows what is selected.
  it('leaves out reasoning settings a row was never given', async () => {
    // A run records its hydrated request and parses it again on resume, so
    // a null here made every such run unreadable after a restart.
    const result = await hydrateChatProvider(
      request({ target: { type: 'browseros', providerId: 'anthropic-1' } }),
      lookup([row({ reasoningEffort: null, reasoningSummary: null })]),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.request.reasoningEffort).toBeUndefined()
    expect(result.request.reasoningSummary).toBeUndefined()
    const recorded = JSON.parse(JSON.stringify(result.request))
    expect(ChatRequestSchema.safeParse(recorded).success).toBe(true)
  })

  // The form of 0.0.203 saved "high" for each of these providers, unasked.
  it('does not take the effort an old form saved for a choice', async () => {
    const effortOf = async (overrides: Partial<ProviderRow>) => {
      const result = await hydrateChatProvider(
        request({ target: { type: 'browseros', providerId: 'anthropic-1' } }),
        lookup([row({ type: 'openai-compatible', ...overrides })]),
      )
      return result.ok && result.request.reasoningEffort
    }
    const chosen = '{"chosen":["reasoningEffort"]}'
    expect(await effortOf({ reasoningEffort: 'high' })).toBeUndefined()
    expect(await effortOf({ reasoningEffort: 'low' })).toBe('low')
    expect(
      await effortOf({ reasoningEffort: 'high', customConfig: chosen }),
    ).toBe('high')
    expect(
      await effortOf({ reasoningEffort: 'high', customConfig: 'not json' }),
    ).toBeUndefined()
    // These were always sent, so they keep being sent.
    for (const type of ['openai', 'ollama', 'lmstudio', 'moonshot']) {
      expect(await effortOf({ type, reasoningEffort: 'high' })).toBe('high')
    }
  })

  it('falls back to the selected provider when none is named', async () => {
    const result = await hydrateChatProvider(
      request(),
      lookup([row({ isDefault: true })]),
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.request.target.providerId).toBe('anthropic-1')
    expect(result.request.provider).toBe('anthropic')
  })

  // The row is the source of truth, so a client holding a copy from before an
  // edit does not get to override it.
  it('prefers the stored row over anything sent inline', async () => {
    const result = await hydrateChatProvider(
      request({
        target: { type: 'browseros', providerId: 'anthropic-1' },
        provider: 'openai',
        model: 'stale-model',
        apiKey: 'sk-stale',
      }),
      lookup([row()]),
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.request).toMatchObject({
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      apiKey: 'sk-stored',
    })
  })

  // A client from before this change ships the whole configuration and never
  // relies on the lookup, so it has to keep working against a server that
  // knows nothing about the id it names.
  it('keeps an inline configuration when the server has no such row', async () => {
    const result = await hydrateChatProvider(
      request({
        target: { type: 'browseros', providerId: 'unknown-1' },
        provider: 'openai',
        model: 'gpt-5.5',
        apiKey: 'sk-inline',
      }),
      lookup([]),
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.request).toMatchObject({
      provider: 'openai',
      model: 'gpt-5.5',
      apiKey: 'sk-inline',
    })
  })

  it('refuses a request that names nothing and has no selection', async () => {
    const result = await hydrateChatProvider(request(), lookup([]))

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toMatch(/none is selected/)
  })

  // Now that either kind can be the default, the roo path has to say so
  // rather than running the conversation on some other provider.
  it('refuses to serve a coding agent on the roo path', async () => {
    const result = await hydrateChatProvider(
      request(),
      lookup([
        row({ id: 'acp-1', kind: 'acp', type: 'claude', isDefault: true }),
      ]),
    )

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toMatch(/coding agent/)
  })

  // The route gates on this: supplying the user's credentials is a privilege
  // the request does not carry on its own.
  it('reports when the configuration came from storage', async () => {
    const result = await hydrateChatProvider(
      request({ target: { type: 'browseros', providerId: 'anthropic-1' } }),
      lookup([row()]),
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.usedStoredProvider).toBe(true)
  })

  it('reports when the request brought its own configuration', async () => {
    const result = await hydrateChatProvider(
      request({
        target: { type: 'browseros', providerId: 'unknown-1' },
        provider: 'openai',
        model: 'gpt-5.5',
        apiKey: 'sk-inline',
      }),
      lookup([]),
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.usedStoredProvider).toBe(false)
  })
})

/**
 * The scheduled-task dialog offers coding agents beside the LLM providers, and
 * the runner can only name the id it was given, on the roo path.
 */
describe('scheduledAgentRequest', () => {
  const AGENT_ID = '00000000-0000-4000-8000-0000000000a1'
  const agent = row({ id: AGENT_ID, kind: 'acp', type: 'codex', name: 'Codex' })
  const scheduled = (overrides: Record<string, unknown> = {}) =>
    request({ isScheduledTask: true, ...overrides })

  it('runs a scheduled task on the coding agent it names', async () => {
    const result = await scheduledAgentRequest(
      scheduled({ target: { type: 'browseros', providerId: AGENT_ID } }),
      lookup([row({ isDefault: true }), agent]),
    )

    expect(result).toMatchObject({
      target: { type: 'codex', agentId: AGENT_ID },
      message: 'hello',
      isScheduledTask: true,
    })
    expect(ChatRequestSchema.safeParse(result).success).toBe(true)
  })

  it('runs a scheduled task that names nothing on a selected agent', async () => {
    const result = await scheduledAgentRequest(
      scheduled(),
      lookup([row(), { ...agent, isDefault: true }]),
    )

    expect(result?.target).toEqual({ type: 'codex', agentId: AGENT_ID })
  })

  it('leaves a scheduled task on an LLM provider alone', async () => {
    const result = await scheduledAgentRequest(
      scheduled({ target: { type: 'browseros', providerId: 'anthropic-1' } }),
      lookup([row(), agent]),
    )

    expect(result).toBeNull()
  })

  // An ordinary chat that names an agent on this path is a client mistake and
  // keeps being refused by hydrateChatProvider.
  it('leaves an ordinary chat alone', async () => {
    const result = await scheduledAgentRequest(
      request({ target: { type: 'browseros', providerId: AGENT_ID } }),
      lookup([agent]),
    )

    expect(result).toBeNull()
  })
})
