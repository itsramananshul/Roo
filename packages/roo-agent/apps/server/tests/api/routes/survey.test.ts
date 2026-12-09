import { describe, expect, it } from 'bun:test'
import type { LanguageModelV3StreamPart } from '@ai-sdk/provider'
import { simulateReadableStream } from 'ai'
import { MockLanguageModelV3 } from 'ai/test'
import { createSurveyRoutes } from '../../../src/api/routes/survey'
import type { ProviderRow } from '../../../src/lib/db/schema'
import {
  INTERVIEW_COMPLETE_MARKER,
  INTERVIEW_KICKOFF,
} from '../../../src/lib/survey/interview-prompts'

function row(overrides: Partial<ProviderRow> = {}): ProviderRow {
  return {
    id: 'openai-1',
    kind: 'llm',
    type: 'openai',
    name: 'My OpenAI',
    baseUrl: null,
    headers: null,
    modelId: 'gpt-5.5',
    supportsImages: true,
    contextWindow: 200000,
    temperature: 0.2,
    apiKey: 'sk-stored',
    accessKeyId: null,
    secretAccessKey: null,
    sessionToken: null,
    resourceName: null,
    region: null,
    reasoningEffort: null,
    reasoningSummary: null,
    isDefault: false,
    workingDirectory: null,
    customConfig: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  } as ProviderRow
}

function lookup(rows: ProviderRow[]) {
  return {
    getWithCredentials: async (id: string) =>
      rows.find((r) => r.id === id) ?? null,
    getDefaultWithCredentials: async () =>
      rows.find((r) => r.isDefault) ?? null,
    listLlm: async () => rows.filter((r) => r.kind === 'llm'),
  }
}

const USAGE = {
  inputTokens: {
    total: 1,
    noCache: 1,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
}

function scriptedModel(deltas: string[], calls: unknown[] = []) {
  return new MockLanguageModelV3({
    doStream: async (options) => {
      calls.push(options)
      const chunks: LanguageModelV3StreamPart[] = [
        { type: 'text-start', id: 't' },
        ...deltas.map(
          (delta): LanguageModelV3StreamPart => ({
            type: 'text-delta',
            id: 't',
            delta,
          }),
        ),
        { type: 'text-end', id: 't' },
        {
          type: 'finish',
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: USAGE,
        },
      ]
      return { stream: simulateReadableStream({ chunks }) }
    },
  })
}

function failingModel(message: string) {
  return new MockLanguageModelV3({
    doStream: async () => {
      throw new Error(message)
    },
  })
}

async function post(
  app: ReturnType<typeof createSurveyRoutes>,
  path: string,
  body: unknown,
) {
  return app.request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function readEvents(response: Response) {
  const text = await response.text()
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

describe('survey routes', () => {
  it('streams the next interviewer message on the selected provider', async () => {
    const calls: Array<{ prompt: Array<{ role: string }> }> = []
    const configs: unknown[] = []
    const app = createSurveyRoutes({
      providerStore: lookup([row({ isDefault: true })]),
      resolveModel: async (config) => {
        configs.push(config)
        return scriptedModel(['Hi! ', 'What brought you to Roo?'], calls)
      },
    })

    const response = await post(app, '/turn', { messages: [] })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('ndjson')

    const events = await readEvents(response)
    expect(events[0]).toEqual({
      type: 'start',
      model: { provider: 'openai', model: 'gpt-5.5' },
    })
    const text = events
      .filter((e) => e.type === 'text')
      .map((e) => e.delta)
      .join('')
    expect(text).toBe('Hi! What brought you to Roo?')
    expect(events.at(-1)).toEqual({ type: 'done' })
    expect(configs[0]).toMatchObject({
      provider: 'openai',
      apiKey: 'sk-stored',
    })

    // The conversation opens with the user, then the system prompt carries
    // the interview script and its completion marker.
    const prompt = calls[0]?.prompt as Array<{
      role: string
      content: unknown
    }>
    expect(prompt[0]?.role).toBe('system')
    expect(JSON.stringify(prompt[0]?.content)).toContain(
      INTERVIEW_COMPLETE_MARKER,
    )
    expect(prompt[1]?.role).toBe('user')
    expect(JSON.stringify(prompt[1]?.content)).toContain(INTERVIEW_KICKOFF)
  })

  it('falls back to the first model provider when a coding agent is selected', async () => {
    const used: unknown[] = []
    const app = createSurveyRoutes({
      providerStore: lookup([
        row({ id: 'agent-1', kind: 'acp', type: 'codex', isDefault: true }),
        row({ id: 'anthropic-1', type: 'anthropic', modelId: 'claude-x' }),
      ]),
      resolveModel: async (config) => {
        used.push(config)
        return scriptedModel(['ok'])
      },
    })

    const response = await post(app, '/turn', {
      messages: [{ role: 'assistant', content: 'First question?' }],
    })
    const events = await readEvents(response)
    expect(events[0]).toMatchObject({
      model: { provider: 'anthropic', model: 'claude-x' },
    })
    expect(used).toHaveLength(1)
  })

  it('refuses when no model provider is connected', async () => {
    const app = createSurveyRoutes({ providerStore: lookup([]) })
    const response = await post(app, '/turn', { messages: [] })
    expect(response.status).toBe(400)
    expect(((await response.json()) as { message: string }).message).toContain(
      'Connect a model provider',
    )
  })

  it('refuses a named coding agent rather than silently switching', async () => {
    const app = createSurveyRoutes({
      providerStore: lookup([row({ id: 'agent-1', kind: 'acp' })]),
    })
    const response = await post(app, '/turn', {
      providerId: 'agent-1',
      messages: [],
    })
    expect(response.status).toBe(400)
  })

  it('reports a provider failure as an error event', async () => {
    const app = createSurveyRoutes({
      providerStore: lookup([row({ isDefault: true })]),
      resolveModel: async () => failingModel('quota exceeded'),
    })
    const events = await readEvents(await post(app, '/turn', { messages: [] }))
    expect(events.at(-1)).toMatchObject({ type: 'error' })
    expect(String(events.at(-1)?.message)).toContain('quota exceeded')
  })

  it('rejects oversized payloads', async () => {
    const app = createSurveyRoutes({
      providerStore: lookup([row({ isDefault: true })]),
      resolveModel: async () => scriptedModel(['x']),
    })
    const response = await post(app, '/turn', {
      messages: [{ role: 'user', content: 'x'.repeat(8_001) }],
    })
    expect(response.status).toBe(400)
  })

  it('returns the model summary text for a transcript', async () => {
    const calls: Array<{ prompt: unknown }> = []
    const app = createSurveyRoutes({
      providerStore: lookup([row({ isDefault: true })]),
      resolveModel: async () => scriptedModel(['{"job":"triage"}'], calls),
    })
    const response = await post(app, '/summary', {
      messages: [
        { role: 'assistant', content: 'What job?' },
        { role: 'user', content: 'Email triage' },
      ],
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      success: true,
      text: '{"job":"triage"}',
      model: { provider: 'openai', model: 'gpt-5.5' },
    })
    expect(JSON.stringify(calls[0]?.prompt)).toContain('User: Email triage')
  })

  it('reports a failed summary', async () => {
    const app = createSurveyRoutes({
      providerStore: lookup([row({ isDefault: true })]),
      resolveModel: async () => failingModel('boom'),
    })
    const response = await post(app, '/summary', {
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(response.status).toBe(502)
    expect(((await response.json()) as { success: boolean }).success).toBe(
      false,
    )
  })
})
