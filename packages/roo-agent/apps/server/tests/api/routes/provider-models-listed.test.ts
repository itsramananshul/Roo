import { describe, expect, it, spyOn } from 'bun:test'
import { createProviderModelRoutes } from '../../../src/api/routes/provider-models'
import { logger } from '../../../src/lib/logger'
import { fetchProviderModelIds } from '../../../src/lib/providers/provider-models'

/** Refreshes one saved provider against the list its service publishes. */
async function isListed(
  type: string,
  modelId: string,
  published: string[],
): Promise<boolean | null> {
  const row = {
    id: 'p1',
    name: 'Provider',
    type,
    modelId,
    baseUrl: 'http://localhost:9999/v1',
    apiKey: null,
    headers: null,
  }
  const body =
    type === 'google'
      ? { models: published.map((name) => ({ name })) }
      : { data: published.map((id) => ({ id })) }
  const routes = createProviderModelRoutes({
    store: {
      listLlm: async () => [row] as never,
      getWithCredentials: async () => row as never,
    },
    fetchModels: (provider) =>
      fetchProviderModelIds(provider, async () => Response.json(body)),
  })
  const response = await routes.request('/refresh', { method: 'POST' })
  const { providers } = await response.json()
  expect(providers[0].status).toBe('refreshed')
  expect(providers[0].selectedModelId).toBe(modelId)
  // The toast reads the refresh, the model chooser reads the status.
  const status = await (await routes.request('/status')).json()
  expect(status.providers[0].selectedModelListed).toBe(
    providers[0].selectedModelListed,
  )
  return providers[0].selectedModelListed
}

describe('a saved model the provider lists under another spelling', () => {
  it('reads an Ollama name without a tag as :latest', async () => {
    const published = ['llama3.2:latest', 'qwen3:8b', 'untagged']
    expect(await isListed('ollama', 'llama3.2', published)).toBe(true)
    expect(await isListed('ollama', 'llama3.2:latest', published)).toBe(true)
    expect(await isListed('ollama', 'untagged:latest', published)).toBe(true)
    expect(await isListed('ollama', 'qwen3:8b', published)).toBe(true)
    // Ollama would look for qwen3:latest, which is not installed.
    expect(await isListed('ollama', 'qwen3', published)).toBe(false)
    expect(await isListed('ollama', 'llama3.2:1b', published)).toBe(false)
  })

  it('ignores OpenRouter routing suffixes, but not listed variants', async () => {
    const published = ['vendor/model', 'vendor/gratis:free']
    for (const suffix of ['nitro', 'floor', 'exacto', 'online']) {
      expect(
        await isListed('openrouter', `vendor/model:${suffix}`, published),
      ).toBe(true)
    }
    expect(
      await isListed('openrouter', 'vendor/gratis:free:online', published),
    ).toBe(true)
    for (const id of [
      'vendor/model:free',
      'vendor/model:batch',
      'vendor/gratis',
      'vendor/gratis:nitro',
      'vendor/gone:nitro',
    ]) {
      expect(await isListed('openrouter', id, published)).toBe(false)
    }
  })

  it('accepts a Gemini id saved with its models/ prefix', async () => {
    const published = ['models/gemini-2.5-flash']
    expect(await isListed('google', 'models/gemini-2.5-flash', published)).toBe(
      true,
    )
    expect(await isListed('google', 'gemini-2.5-flash', published)).toBe(true)
    expect(await isListed('google', 'models/gemini-1.0-pro', published)).toBe(
      false,
    )
  })

  it('follows an Anthropic alias to its dated id', async () => {
    const published = ['claude-opus-4-6', 'claude-haiku-4-5-20251001']
    expect(await isListed('anthropic', 'claude-haiku-4-5', published)).toBe(
      true,
    )
    expect(await isListed('anthropic', 'claude-opus-4-6', published)).toBe(true)
    // Retired models leave the list together with their dated id.
    for (const id of [
      'claude-sonnet-4-5',
      'claude-haiku-4',
      'claude-haiku-4-5-20250101',
    ]) {
      expect(await isListed('anthropic', id, published)).toBe(false)
    }
  })

  it('compares other providers exactly', async () => {
    expect(
      await isListed('openai-compatible', 'llama3.2', ['llama3.2:latest']),
    ).toBe(false)
    expect(await isListed('openai', 'gpt-x', ['gpt-x-20250101'])).toBe(false)
    expect(await isListed('openai', 'gpt-x', ['gpt-x'])).toBe(true)
  })

  it('redacts a key repeated in a failed refresh log', async () => {
    const secret = `sk-${'f'.repeat(32)}`
    const row = {
      id: 'p1',
      name: 'Provider',
      type: 'openai-compatible',
      modelId: 'm',
      baseUrl: 'http://localhost:9999/v1',
      apiKey: null,
      headers: null,
    }
    const routes = createProviderModelRoutes({
      store: {
        listLlm: async () => [row] as never,
        getWithCredentials: async () => row as never,
      },
      fetchModels: async () => {
        throw new Error(`Provider refused key ${secret}`)
      },
    })
    const warn = spyOn(logger, 'warn').mockImplementation(() => {})
    try {
      const response = await routes.request('/refresh', { method: 'POST' })
      const { providers } = (await response.json()) as {
        providers: { status: string }[]
      }
      expect(providers[0]?.status).toBe('failed')
      const logged = JSON.stringify(warn.mock.calls)
      expect(logged).toContain('[REDACTED]')
      expect(logged).not.toContain('ffffffffff')
    } finally {
      warn.mockRestore()
    }
  })

  it('redacts a configured key with no fixed shape from the refresh log', async () => {
    const secret = 'plain-provider-key-42'
    const row = {
      id: 'p1',
      name: 'Provider',
      type: 'openai-compatible',
      modelId: 'm',
      baseUrl: 'http://localhost:9999/v1',
      apiKey: null,
      headers: null,
    }
    const routes = createProviderModelRoutes({
      store: {
        listLlm: async () => [row] as never,
        getWithCredentials: async () => ({ ...row, apiKey: secret }) as never,
      },
      fetchModels: async () => {
        throw new Error(`Provider refused key ${secret}`)
      },
    })
    const warn = spyOn(logger, 'warn').mockImplementation(() => {})
    try {
      const response = await routes.request('/refresh', { method: 'POST' })
      const { providers } = (await response.json()) as {
        providers: { status: string; error?: string }[]
      }
      expect(providers[0]?.status).toBe('failed')
      expect(providers[0]?.error).toContain('[REDACTED]')
      expect(providers[0]?.error).not.toContain(secret)
      const logged = JSON.stringify(warn.mock.calls)
      expect(logged).toContain('[REDACTED]')
      expect(logged).not.toContain(secret)
    } finally {
      warn.mockRestore()
    }
  })
})
