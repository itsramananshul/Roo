/**
 * What automatic learning really sends to each kind of provider, and whether
 * the answer ends up in memory. The network is faked; everything else is real.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initializeOAuth, shutdownOAuth } from '../../../src/lib/clients/oauth'
import { closeDb, initializeDb } from '../../../src/lib/db'
import { MemoryService } from '../../../src/lib/memory/memory-service'
import { dbMemoryStore } from '../../../src/lib/memory/memory-store'
import { dbProviderStore } from '../../../src/lib/providers/provider-store'

const ROO_ID = 'roo-1'
const NOTE = 'User prefers aisle seats'
const LEARNED = {
  notes: [{ text: NOTE, kind: 'preference', scope: null, supersedes: null }],
  retire: null,
  summary: 'Asked about flights.',
  topics: ['flights'],
}

type Json = Record<string, unknown>

const realFetch = globalThis.fetch
let dir: string
let db: ReturnType<typeof initializeDb>

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'roo-memory-extraction-'))
  db = initializeDb({ dbPath: join(dir, 'roo.sqlite') })
})

afterEach(async () => {
  globalThis.fetch = realFetch
  shutdownOAuth()
  closeDb()
  await rm(dir, { recursive: true, force: true })
})

/** Answers every provider request with `answer` and records what was sent. */
function fakeProvider(answer: (body: Json) => Response): Json[] {
  const sent: Json[] = []
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Json
    sent.push(body)
    return answer(body)
  }) as typeof fetch
  return sent
}

function chatCompletion(content: unknown): Response {
  return Response.json({
    id: 'x',
    object: 'chat.completion',
    created: 1,
    model: 'm',
    choices: [
      {
        index: 0,
        finish_reason: 'stop',
        message: { role: 'assistant', content: JSON.stringify(content) },
      },
    ],
  })
}

function eventStream(content: unknown): Response {
  const events = [
    {
      type: 'response.output_text.delta',
      item_id: 'm',
      output_index: 0,
      content_index: 0,
      delta: JSON.stringify(content),
    },
    {
      type: 'response.completed',
      response: {
        id: 'r',
        output: [],
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
  ]
  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

function openAIResponse(content: unknown): Response {
  return Response.json({
    id: 'r',
    object: 'response',
    created_at: 1,
    model: 'm',
    status: 'completed',
    output: [
      {
        type: 'message',
        id: 'm',
        role: 'assistant',
        status: 'completed',
        content: [
          {
            type: 'output_text',
            text: JSON.stringify(content),
            annotations: [],
          },
        ],
      },
    ],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  })
}

/** What strict mode of OpenAI or Azure refuses in a schema, if anything. */
function strictModeProblem(schema: unknown, path = '$'): string | null {
  if (!schema || typeof schema !== 'object') return null
  if (Array.isArray(schema)) {
    for (const [i, item] of schema.entries()) {
      const problem = strictModeProblem(item, `${path}[${i}]`)
      if (problem) return problem
    }
    return null
  }
  const node = schema as Json
  for (const keyword of ['minLength', 'maxLength', 'minItems', 'maxItems']) {
    if (keyword in node) return `${path}: '${keyword}' is not permitted`
  }
  const properties = (node.properties ?? {}) as Json
  for (const key of Object.keys(properties)) {
    if (!((node.required ?? []) as string[]).includes(key)) {
      return `${path}: missing '${key}' in required`
    }
    const problem = strictModeProblem(properties[key], `${path}.${key}`)
    if (problem) return problem
  }
  return (
    strictModeProblem(node.items, `${path}.items`) ??
    strictModeProblem(node.anyOf, `${path}.anyOf`)
  )
}

async function selectProvider(
  type: Parameters<typeof dbProviderStore.upsert>[0]['type'],
  modelId = 'gpt-5.5',
): Promise<void> {
  await dbProviderStore.upsert({
    id: 'p',
    type,
    name: 'p',
    modelId,
    contextWindow: 200_000,
    apiKey: 'fake-key',
    baseUrl: 'http://127.0.0.1:9/v1',
  } as Parameters<typeof dbProviderStore.upsert>[0])
  await dbProviderStore.setDefault('p')
}

async function learn(
  userMessage = 'Remember that I always want an aisle seat',
): Promise<void> {
  await new MemoryService({ rooId: ROO_ID }).learn({
    conversationId: 'c1',
    userMessage,
    assistantMessage: 'Noted.',
    candidates: { notes: [], summaries: [] },
  })
}

async function learnedNotes(): Promise<string[]> {
  return (await dbMemoryStore.listNotes()).map((note) => note.text)
}

describe('learning with a signed-in provider', () => {
  for (const type of ['chatgpt-pro', 'github-copilot', 'qwen-code'] as const) {
    test(type, async () => {
      initializeOAuth(db.db, ROO_ID).storeTokens(type, {
        accessToken: 'fake',
        refreshToken: 'fake',
        expiresIn: 3600,
      })
      await selectProvider(type)
      fakeProvider((body) =>
        body.stream ? eventStream(LEARNED) : chatCompletion(LEARNED),
      )

      await learn()

      expect(await learnedNotes()).toEqual([NOTE])
    })
  }

  test('a refused ChatGPT request ends quietly and stores nothing', async () => {
    initializeOAuth(db.db, ROO_ID).storeTokens('chatgpt-pro', {
      accessToken: 'fake',
      refreshToken: 'fake',
      expiresIn: 3600,
    })
    await selectProvider('chatgpt-pro')
    const sent = fakeProvider(() =>
      Response.json({ error: { message: 'no' } }, { status: 400 }),
    )

    await learn()

    expect(sent).toHaveLength(1)
    expect(await learnedNotes()).toEqual([])
  })
})

describe('learning with a provider that enforces a strict schema', () => {
  for (const type of ['openai', 'azure', 'openrouter'] as const) {
    test(type, async () => {
      await selectProvider(type)
      const problems: (string | null)[] = []
      fakeProvider((body) => {
        const responses = (body.text as Json | undefined)?.format as Json
        const chat = (body.response_format as Json | undefined)
          ?.json_schema as Json
        const format = responses ?? chat
        expect(format.strict).toBe(true)
        const problem = strictModeProblem(format.schema)
        problems.push(problem)
        if (problem) {
          return Response.json({ error: { message: problem } }, { status: 400 })
        }
        return responses ? openAIResponse(LEARNED) : chatCompletion(LEARNED)
      })

      await learn()

      expect(problems).toEqual([null])
      expect(await learnedNotes()).toEqual([NOTE])
      expect((await dbMemoryStore.getSummary('c1'))?.summary).toBe(
        LEARNED.summary,
      )
    })
  }
})

describe('learning with an OpenAI-compatible server', () => {
  for (const type of [
    'openai-compatible',
    'ollama',
    'lmstudio',
    'moonshot',
  ] as const) {
    test(type, async () => {
      await selectProvider(type)
      const sent = fakeProvider((body) => {
        const format = (body.response_format as Json).type
        if (type === 'lmstudio' && format === 'json_object') {
          return Response.json(
            { error: "'response_format.type' must be 'json_schema' or 'text'" },
            { status: 400 },
          )
        }
        // A model can only use the field names it was told.
        const told = JSON.stringify(body.messages)
        return chatCompletion(
          ['json', 'notes', 'text', 'kind', 'summary', 'topics'].every((word) =>
            told.includes(word === 'json' ? 'JSON' : `\\"${word}\\"`),
          )
            ? LEARNED
            : { memories: [{ note: NOTE }] },
        )
      })

      await learn()

      expect(sent).toHaveLength(1)
      expect(await learnedNotes()).toEqual([NOTE])
    })
  }
})

test('a later turn is given the summary of the chat so far', async () => {
  await selectProvider('openai-compatible')
  const answers = [
    'Planned a trip to Kyoto in April.',
    'Planned a trip to Kyoto in April and converted 20 USD to EUR.',
  ]
  const sent = fakeProvider(() =>
    chatCompletion({ notes: [], summary: answers.shift() }),
  )

  await learn('Plan my trip')
  await learn('What is 20 USD in EUR?')

  expect(JSON.stringify(sent[0].messages)).not.toContain('Kyoto')
  expect(JSON.stringify(sent[1].messages)).toContain(
    'Planned a trip to Kyoto in April.',
  )
  expect((await dbMemoryStore.getSummary('c1'))?.summary).toContain('Kyoto')

  // With chat history switched off, the old summary is not sent anywhere.
  await dbMemoryStore.updateSettings({ historyEnabled: false })
  answers.push('unused')
  await learn('And in yen?')
  expect(JSON.stringify(sent[2].messages)).not.toContain('Kyoto')
})
