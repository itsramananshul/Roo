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
  notes: [{ text: NOTE, kind: 'preference' }],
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
