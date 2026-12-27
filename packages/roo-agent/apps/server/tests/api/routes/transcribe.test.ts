import { describe, expect, it, spyOn } from 'bun:test'
import { createTranscribeRoutes } from '../../../src/api/routes/transcribe'
import type { ProviderRow } from '../../../src/lib/db/schema'
import { logger } from '../../../src/lib/logger'
import {
  isoLanguage,
  MAX_TRANSCRIPTION_AUDIO_BYTES,
} from '../../../src/lib/transcription/transcription-providers'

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

function store(rows: ProviderRow[]) {
  return {
    list: async () =>
      rows.map(({ apiKey, ...rest }) => ({
        ...rest,
        hasApiKey: Boolean(apiKey),
        hasAccessKeyId: false,
        hasSecretAccessKey: false,
        hasSessionToken: false,
      })),
    getWithCredentials: async (id: string) =>
      rows.find((r) => r.id === id) ?? null,
  } as never
}

interface Call {
  model: string
  rowId: string
  mediaType: string
  language?: string
  bytes: number
}

function app(rows: ProviderRow[], fail?: string) {
  const calls: Call[] = []
  const routes = createTranscribeRoutes({
    providerStore: store(rows),
    createModel: (r, model) => ({ rowId: r.id, model }) as never,
    transcribe: async (input) => {
      if (fail) throw new Error(fail)
      const model = input.model as unknown as { rowId: string; model: string }
      calls.push({
        model: model.model,
        rowId: model.rowId,
        mediaType: input.mediaType,
        language: input.language,
        bytes: input.audio.byteLength,
      })
      return 'hello world'
    },
  })
  return { routes, calls }
}

function form(fields: Record<string, string> = {}, audio = true) {
  const data = new FormData()
  if (audio) {
    data.append(
      'audio',
      new File([new Uint8Array([1, 2, 3])], 'clip.webm', {
        type: 'audio/webm;codecs=opus',
      }),
    )
  }
  for (const [key, value] of Object.entries(fields)) data.append(key, value)
  return { method: 'POST', body: data }
}

describe('/transcribe', () => {
  it('lists only providers that can transcribe, default first', async () => {
    const { routes } = app([
      row({ id: 'anthropic', type: 'anthropic' }),
      row({ id: 'openai-nokey', apiKey: null }),
      row({ id: 'compat', type: 'openai-compatible', baseUrl: 'http://x/v1' }),
      row({ id: 'openai-default', isDefault: true }),
      row({ id: 'agent', kind: 'acp' as never }),
    ])
    const res = await routes.request('/providers')
    const body = (await res.json()) as {
      providers: Array<{ id: string; defaultModel: string | null }>
    }
    expect(body.providers.map((p) => p.id)).toEqual([
      'openai-default',
      'compat',
    ])
    expect(body.providers[0]?.defaultModel).toBe('whisper-1')
    expect(body.providers[1]?.defaultModel).toBeNull()
  })

  it('says how to fix it when no provider can transcribe', async () => {
    const { routes, calls } = app([row({ type: 'anthropic' })])
    const res = await routes.request('/', form())
    expect(res.status).toBe(400)
    const body = (await res.json()) as { code: string; error: string }
    expect(body.code).toBe('no_provider')
    expect(body.error).toEndWith('Settings → Voice.')
    expect(calls).toHaveLength(0)
  })

  it('transcribes with the first eligible provider and its default model', async () => {
    const { routes, calls } = app([row()])
    const res = await routes.request('/', form({ language: 'en-US' }))
    expect(res.status).toBe(200)
    expect(((await res.json()) as { text: string }).text).toBe('hello world')
    expect(calls).toEqual([
      {
        rowId: 'openai-1',
        model: 'whisper-1',
        mediaType: 'audio/webm',
        language: 'en-US',
        bytes: 3,
      },
    ])
  })

  it('honours an explicit provider and model', async () => {
    const { routes, calls } = app([
      row(),
      row({ id: 'groq', type: 'openai-compatible', baseUrl: 'http://g/v1' }),
    ])
    const res = await routes.request(
      '/',
      form({ providerId: 'groq', model: 'whisper-large-v3-turbo' }),
    )
    expect(res.status).toBe(200)
    expect(calls[0]).toMatchObject({
      rowId: 'groq',
      model: 'whisper-large-v3-turbo',
    })
  })

  it('requires a model where the protocol has no default', async () => {
    const { routes } = app([
      row({ id: 'groq', type: 'openai-compatible', baseUrl: 'http://g/v1' }),
    ])
    const res = await routes.request('/', form())
    expect(res.status).toBe(400)
    expect(((await res.json()) as { code: string }).code).toBe('model_required')
  })

  it('does not fall back when the named provider is gone', async () => {
    const { routes, calls } = app([row()])
    const res = await routes.request('/', form({ providerId: 'deleted' }))
    expect(res.status).toBe(400)
    // Its id means nothing to the user, and its name is gone.
    expect(await res.json()).toEqual({
      code: 'unknown_provider',
      error:
        'The provider chosen for voice input isn’t available any more. Choose another one in Settings → Voice.',
    })
    expect(calls).toHaveLength(0)
  })

  it('names the chosen provider when it is there but cannot be used', async () => {
    const { routes } = app([
      row(),
      row({ id: 'nokey', name: 'Work account', apiKey: null }),
    ])
    const res = await routes.request('/', form({ providerId: 'nokey' }))
    expect(await res.json()).toEqual({
      code: 'unknown_provider',
      error:
        'Work account can’t be used for voice input right now. Choose another one in Settings → Voice.',
    })
  })

  it('rejects a request without audio', async () => {
    const { routes } = app([row()])
    const res = await routes.request('/', form({}, false))
    expect(res.status).toBe(400)
    expect(((await res.json()) as { code: string }).code).toBe('no_audio')
  })

  // 16 kHz WAV reaches the providers' 25 MB after under 14 minutes.
  it('takes a long recording on this machine, but not to a provider', async () => {
    const received: number[] = []
    const routes = createTranscribeRoutes({
      providerStore: store([row()]),
      createModel: () => ({}) as never,
      transcribe: async () => 'from the provider',
      local: {
        transcribe: async (input: { audio: Uint8Array }) => {
          received.push(input.audio.byteLength)
          return { text: 'a long talk', engine: 'apple' }
        },
      } as never,
    })
    const bytes = MAX_TRANSCRIPTION_AUDIO_BYTES + 1
    const send = (fields: Record<string, string>) => {
      const data = new FormData()
      data.append(
        'audio',
        new File([new Uint8Array(bytes)], 'clip.wav', { type: 'audio/wav' }),
      )
      for (const [key, value] of Object.entries(fields)) data.append(key, value)
      return routes.request('/', { method: 'POST', body: data })
    }

    const local = await send({ engine: 'local' })
    expect(local.status).toBe(200)
    expect(received).toEqual([bytes])

    const provider = await send({})
    expect(provider.status).toBe(413)
  })

  it('reports the provider error', async () => {
    const { routes } = app([row()], 'Incorrect API key provided')
    const res = await routes.request('/', form())
    expect(res.status).toBe(502)
    const body = (await res.json()) as { code: string; error: string }
    expect(body.code).toBe('provider_error')
    expect(body.error).toContain('Incorrect API key provided')
  })
})

describe('isoLanguage', () => {
  it('reduces BCP 47 tags to the ISO-639-1 subtag', () => {
    expect(isoLanguage('en-US')).toBe('en')
    expect(isoLanguage('pt_BR')).toBe('pt')
    expect(isoLanguage('')).toBeUndefined()
    expect(isoLanguage(undefined)).toBeUndefined()
    expect(isoLanguage('???')).toBeUndefined()
  })
})

describe('transcribeAudio', () => {
  it('uploads a WebM clip under its own extension with an ISO language', async () => {
    const { createOpenAI } = await import('@ai-sdk/openai')
    const { transcribeAudio } = await import(
      '../../../src/lib/transcription/transcription-providers'
    )
    const seen: { url?: string; form?: FormData } = {}
    const model = createOpenAI({
      apiKey: 'test-key',
      baseURL: 'http://transcriber.test/v1',
      fetch: (async (url: string, init: RequestInit) => {
        seen.url = String(url)
        seen.form = init.body as FormData
        return new Response(JSON.stringify({ text: ' hi there ' }), {
          headers: { 'content-type': 'application/json' },
        })
      }) as never,
    }).transcription('whisper-1')

    const text = await transcribeAudio({
      model,
      audio: new Uint8Array([1, 2, 3]),
      mediaType: 'video/webm;codecs=opus',
      language: 'en-GB',
    })

    expect(text).toBe('hi there')
    expect(seen.url).toBe('http://transcriber.test/v1/audio/transcriptions')
    // The wire form is what the provider reads the format from.
    const wire = await new Response(seen.form).text()
    expect(wire).toContain('name="file"; filename="audio.webm"')
    expect(seen.form?.get('language')).toBe('en')
    expect(seen.form?.get('model')).toBe('whisper-1')
  })
})

describe('/transcribe with a provider that only takes or sends plain JSON', () => {
  async function transcribe(
    overrides: Partial<ProviderRow>,
    model: string,
    reply: (form: FormData) => Response,
  ) {
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (request) => reply((await request.formData()) as FormData),
    })
    try {
      const routes = createTranscribeRoutes({
        providerStore: store([
          row({ ...overrides, baseUrl: `http://127.0.0.1:${server.port}/v1` }),
        ]),
      })
      const res = await routes.request('/', form({ model, language: 'en-US' }))
      return { status: res.status, body: await res.json() }
    } finally {
      await server.stop(true)
    }
  }

  // OpenAI's rule for its gpt-4o transcription models.
  const jsonOnly = (request: FormData) =>
    request.get('response_format') === 'json'
      ? Response.json({ text: 'Hello.' })
      : Response.json(
          { error: { message: "response_format 'verbose_json' is refused" } },
          { status: 400 },
        )

  it.each([
    ['openai-compatible', 'openai/gpt-4o-mini-transcribe'],
    ['openai', 'gpt-4o-mini-transcribe-2025-12-15'],
    ['azure', 'my-transcribe'],
  ])('asks %s for plain JSON (%s)', async (type, model) => {
    const { status, body } = await transcribe({ type }, model, jsonOnly)
    expect(body).toMatchObject({ text: 'Hello.' })
    expect(status).toBe(200)
  })

  // LocalAI's segments lack fields OpenAI sends.
  it.each(['whisper-1', 'whisper-large'])(
    'reads the text of a verbose reply (%s)',
    async (model) => {
      const { body } = await transcribe(
        { type: 'openai-compatible' },
        model,
        () =>
          Response.json({
            text: 'Hello.',
            segments: [
              { id: 0, start: 0, end: 1, text: 'Hello.', tokens: [1] },
            ],
          }),
      )
      expect(body).toMatchObject({ text: 'Hello.' })
    },
  )

  it('keeps the provider’s own error', async () => {
    const { status, body } = await transcribe({ type: 'openai' }, 'm', () =>
      Response.json({ error: { message: 'bad key' } }, { status: 401 }),
    )
    expect(status).toBe(502)
    expect(JSON.stringify(body)).toContain('bad key')
  })

  it('keeps a key repeated in a failed transcription out of the log', async () => {
    const secret = `sk-${'g'.repeat(32)}`
    const { routes } = app([row()], `bad key ${secret}`)
    const warn = spyOn(logger, 'warn').mockImplementation(() => {})
    try {
      const res = await routes.request('/', form())
      expect(res.status).toBe(502)
      const logged = JSON.stringify(warn.mock.calls)
      expect(logged).toContain('[REDACTED]')
      expect(logged).not.toContain('gggggggggg')
    } finally {
      warn.mockRestore()
    }
  })

  it('redacts a configured key with no fixed shape from the transcription log', async () => {
    const secret = 'plain-provider-key-42'
    const { routes } = app([row({ apiKey: secret })], `bad key ${secret}`)
    const warn = spyOn(logger, 'warn').mockImplementation(() => {})
    try {
      const res = await routes.request('/', form())
      expect(res.status).toBe(502)
      expect(JSON.stringify(await res.json())).not.toContain(secret)
      const logged = JSON.stringify(warn.mock.calls)
      expect(logged).toContain('[REDACTED]')
      expect(logged).not.toContain(secret)
    } finally {
      warn.mockRestore()
    }
  })
})
