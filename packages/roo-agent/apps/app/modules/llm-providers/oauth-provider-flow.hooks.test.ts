import { afterEach, beforeAll, describe, expect, it, mock } from 'bun:test'
import * as _providerTemplates from '../../lib/llm-providers/providerTemplates'
import type { LlmProviderConfig } from '../../lib/llm-providers/types'
import { planProviderSave } from './llm-providers.helpers'
import type { OAuthProviderFlowConfig } from './oauth-provider-flow.hooks'

// sonner is an npm package; total-replacement is intentional.
mock.module('sonner', () => ({
  toast: {
    error: () => {},
    info: () => {},
    success: () => {},
  },
}))

// Bun's module registry is process-scoped, so complete replacements are
// checked against the real module shape and partial mocks pass through exports.
const clientOauthMock = {
  requestDeviceCode: async () => {
    throw new Error('not used')
  },
  startTokenPolling: () => {},
} satisfies typeof import('@/lib/llm-providers/client-oauth')
mock.module('@/lib/llm-providers/client-oauth', () => clientOauthMock)

const providerDisplayNamesMock = {
  CHATGPT_PROVIDER_DISPLAY_NAME: 'ChatGPT',
} satisfies typeof import('@/lib/llm-providers/provider-display-names')
mock.module(
  '@/lib/llm-providers/provider-display-names',
  () => providerDisplayNamesMock,
)

mock.module('@/lib/llm-providers/providerTemplates', () => ({
  ..._providerTemplates,
  getProviderTemplate: (providerType: string) =>
    providerType === 'chatgpt-pro'
      ? {
          defaultModelId: 'gpt-5.5',
          supportsImages: true,
          contextWindow: 1050000,
        }
      : undefined,
}))

const oauthStatusHooksMock = {
  isNewSignIn: () => false,
  useOAuthStatus: () => ({
    status: null,
    isPolling: false,
    startPolling: () => {},
    stopPolling: () => {},
    refresh: async () => null,
    disconnect: async () => {},
  }),
} satisfies typeof import('@/modules/llm-providers/oauth-status.hooks')
mock.module(
  '@/modules/llm-providers/oauth-status.hooks',
  () => oauthStatusHooksMock,
)

const chatgptConfig: OAuthProviderFlowConfig = {
  providerType: 'chatgpt-pro',
  displayName: 'ChatGPT',
}

let saveOAuthProviderFromStatus: typeof import('./oauth-provider-flow.hooks').saveOAuthProviderFromStatus
let requestServerAuth: typeof import('./oauth-provider-flow.hooks').requestServerAuth

beforeAll(async () => {
  ;({ requestServerAuth, saveOAuthProviderFromStatus } = await import(
    './oauth-provider-flow.hooks'
  ))
})

describe('requestServerAuth', () => {
  const realFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = realFetch
  })
  const answer = (response: Response) => {
    globalThis.fetch = (async () => response) as unknown as typeof fetch
    return requestServerAuth('http://127.0.0.1:9105', 'chatgpt-pro')
  }

  it('returns the address to open, or the device code to show', async () => {
    const authorizationUrl = 'https://auth.example.test/authorize?state=1'
    expect(await answer(Response.json({ authorizationUrl }))).toEqual({
      authorizationUrl,
    })
    const code = { userCode: 'AB-12', verificationUri: 'https://x.test/device' }
    expect(await answer(Response.json({ ...code, expiresIn: 900 }))).toEqual(
      code,
    )
  })

  it('reports why a sign-in could not start', async () => {
    await expect(
      answer(Response.json({ error: 'callback port busy' }, { status: 503 })),
    ).rejects.toThrow('callback port busy')
    await expect(answer(new Response('no', { status: 400 }))).rejects.toThrow(
      'Server returned 400',
    )
    await expect(answer(Response.json({}))).rejects.toThrow(
      'Invalid response from server',
    )
  })
})

describe('saveOAuthProviderFromStatus', () => {
  it('waits for provider storage before resolving', async () => {
    let resolveSave: (() => void) | undefined
    let settled = false
    let savedProvider: LlmProviderConfig | undefined

    const promise = saveOAuthProviderFromStatus({
      config: chatgptConfig,
      status: { email: 'user@example.com' },
      now: 1234,
      saveProvider: async (provider) => {
        savedProvider = provider
        await new Promise<void>((resolve) => {
          resolveSave = resolve
        })
      },
    })
    promise.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      },
    )

    await Promise.resolve()

    expect(settled).toBe(false)
    expect(savedProvider).toMatchObject({
      id: 'chatgpt-pro-1234',
      type: 'chatgpt-pro',
      name: 'ChatGPT',
      modelId: 'gpt-5.5',
      contextWindow: 1050000,
      reasoningEffort: 'medium',
      reasoningSummary: 'auto',
    })

    resolveSave?.()
    const provider = await promise

    expect(settled).toBe(true)
    if (!savedProvider) throw new Error('Provider was not saved')
    expect(provider).toEqual(savedProvider)
  })

  it('keeps the saved provider settings when signing in again', async () => {
    const fresh = await saveOAuthProviderFromStatus({
      config: chatgptConfig,
      status: { email: 'user@example.com' },
      now: 2000,
      saveProvider: async () => {},
    })
    const existing: LlmProviderConfig = {
      id: 'chatgpt-pro-old',
      type: 'chatgpt-pro',
      name: 'My ChatGPT',
      modelId: 'my-chosen-model',
      supportsImages: false,
      contextWindow: 55555,
      temperature: 0.7,
      reasoningEffort: 'high',
      reasoningSummary: 'concise',
      createdAt: 1111,
      updatedAt: 1111,
    }

    const { saved, removedIds } = planProviderSave([existing], fresh, 3000)

    expect(saved).toMatchObject({
      id: 'chatgpt-pro-old',
      type: 'chatgpt-pro',
      name: 'My ChatGPT',
      modelId: 'my-chosen-model',
      supportsImages: false,
      contextWindow: 55555,
      temperature: 0.7,
      reasoningEffort: 'high',
      reasoningSummary: 'concise',
      createdAt: 1111,
      updatedAt: 3000,
    })
    expect(removedIds).toEqual([])
  })

  it('surfaces storage failures to the caller', async () => {
    await expect(
      saveOAuthProviderFromStatus({
        config: chatgptConfig,
        status: {},
        now: 1234,
        saveProvider: async () => {
          throw new Error('storage failed')
        },
      }),
    ).rejects.toThrow('storage failed')
  })
})
