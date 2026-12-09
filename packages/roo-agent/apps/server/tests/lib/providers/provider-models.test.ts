import { describe, expect, it } from 'bun:test'
import { fetchProviderModelIds } from '../../../src/lib/providers/provider-models'

type Call = { url: string; headers: Record<string, string> }

function stubFetch(status: number, body: unknown, calls: Call[] = []) {
  return async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string> })
    return new Response(JSON.stringify(body), { status })
  }
}

const base = { baseUrl: null, apiKey: null, headers: null }

describe('fetchProviderModelIds', () => {
  it('reads an OpenAI-style list with the saved key and headers', async () => {
    const calls: Call[] = []
    const result = await fetchProviderModelIds(
      {
        ...base,
        type: 'openai-compatible',
        baseUrl: 'http://localhost:9999/v1/',
        apiKey: 'sk-test',
        headers: { 'X-Org': 'a' },
      },
      stubFetch(
        200,
        { data: [{ id: 'm1' }, { id: 'm2' }, { nope: 1 }] },
        calls,
      ),
    )
    expect(result).toEqual({ status: 'refreshed', modelIds: ['m1', 'm2'] })
    expect(calls[0]?.url).toBe('http://localhost:9999/v1/models')
    expect(calls[0]?.headers).toMatchObject({
      Authorization: 'Bearer sk-test',
      'X-Org': 'a',
    })
  })

  it('uses documented defaults and each API shape', async () => {
    const calls: Call[] = []
    const google = await fetchProviderModelIds(
      { ...base, type: 'google', apiKey: 'g' },
      stubFetch(200, { models: [{ name: 'models/gemini-x' }] }, calls),
    )
    expect(google).toEqual({ status: 'refreshed', modelIds: ['gemini-x'] })
    expect(calls[0]?.url).toStartWith(
      'https://generativelanguage.googleapis.com/v1beta/models',
    )
    expect(calls[0]?.headers['x-goog-api-key']).toBe('g')

    await fetchProviderModelIds(
      { ...base, type: 'anthropic', apiKey: 'a' },
      stubFetch(200, { data: [] }, calls),
    )
    expect(calls[1]?.url).toStartWith('https://api.anthropic.com/v1/models')
    expect(calls[1]?.headers).toMatchObject({
      'x-api-key': 'a',
      'anthropic-version': '2023-06-01',
    })
  })

  it('reports providers without a list as catalog, not failure', async () => {
    const result = await fetchProviderModelIds(
      { ...base, type: 'chatgpt-pro' },
      stubFetch(500, {}),
    )
    expect(result.status).toBe('catalog')
  })

  it('throws a short reason on refusal or missing base URL', async () => {
    await expect(
      fetchProviderModelIds(
        { ...base, type: 'openai', apiKey: 'bad' },
        stubFetch(401, {}),
      ),
    ).rejects.toThrow('refused the saved credential (401)')
    await expect(
      fetchProviderModelIds({ ...base, type: 'ollama' }, stubFetch(200, {})),
    ).rejects.toThrow('No base URL')
  })
})
