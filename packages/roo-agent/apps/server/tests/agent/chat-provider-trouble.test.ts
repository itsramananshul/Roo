/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * What a chat does when the model provider refuses or breaks a reply: a real
 * ChatService, agent and /mcp route, with a scripted model server.
 * It lives in the agent group for the reason given in chat-model-steer.test.ts.
 */

import { afterEach, describe, expect, it } from 'bun:test'
import type { UIMessage } from 'ai'
import * as aiModule from 'ai'
import { Hono } from 'hono'
import * as aiSdkAgentModule from '../../src/agent/ai-sdk-agent'
import { SessionStore } from '../../src/agent/session-store'
import { createMcpRoutes } from '../../src/api/routes/mcp'
import { ChatService } from '../../src/api/services/chat-service'
import { ConversationRuns } from '../../src/api/services/conversation-runs'
import { BrowserMcpModule } from '../../src/api/services/mcp/browser-mcp-module'

const isolated =
  typeof aiSdkAgentModule.createAgentPrepareStep === 'function' &&
  !('mock' in aiModule.createAgentUIStream)

interface Call {
  /** The number of this request, from 0. */
  n: number
  /** The whole request as sent. */
  body: string
  /** The latest user message. */
  asked: string
}
type Reply =
  | { text: string; finish?: string }
  | { tool: true }
  | { cutAfter: string }
  | Response

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

function sse(delta: object, finish: string): Response {
  const chunk = (choice: object) =>
    `data: ${JSON.stringify({
      id: 'x',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'm',
      choices: [{ index: 0, finish_reason: null, delta: {}, ...choice }],
    })}\n\n`
  return new Response(
    `${chunk({ delta })}${chunk({ finish_reason: finish })}data: [DONE]\n\n`,
    { headers: { 'Content-Type': 'text/event-stream' } },
  )
}

/** A reply whose connection breaks after a few words. */
function cutOff(content: string): Response {
  const whole = sse({ content }, 'stop')
  const sent = whole.text().then((text) => text.split('\n\n')[0])
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode(`${await sent}\n\n`))
      controller.close()
    },
  })
  return new Response(body, { headers: whole.headers })
}

const refusal = (status: number, message: string) =>
  Response.json({ error: { message } }, { status })

/** A chat with a model that answers as `script` says. */
function openChat(
  script: (call: Call) => Reply,
  { contextWindowSize = 200_000, isRealClock = false } = {},
) {
  const calls: Call[] = []
  const model = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const body = await request.text()
      const { messages } = JSON.parse(body) as {
        messages: Array<{ role: string; content: unknown }>
      }
      const last = messages.findLast(({ role }) => role === 'user')
      const call = {
        n: calls.length,
        body,
        asked: JSON.stringify(last?.content),
      }
      calls.push(call)
      if (calls.length > 60) return refusal(401, 'endless loop')
      const reply = script(call)
      if (reply instanceof Response) return reply
      if ('text' in reply)
        return sse({ content: reply.text }, reply.finish ?? 'stop')
      if ('cutAfter' in reply) return cutOff(reply.cutAfter)
      const tool = {
        index: 0,
        id: `call-${call.n}`,
        type: 'function',
        function: { name: 'tabs', arguments: '{"action":"list"}' },
      }
      return sse({ tool_calls: [tool] }, 'tool_calls')
    },
  })
  const runs = new ConversationRuns()
  // A made-up clock: every wait is over at once, and is noted here.
  const waits: number[] = []
  let time = Date.now()
  const outageClock = {
    now: () => time,
    sleepUntil: async (until: number) => {
      waits.push(Math.round((until - time) / 1000))
      time = until
    },
  }
  // One long page title, so every step adds about 5,000 tokens.
  const page = { pageId: 1, tabId: 1, url: 'https://a.test/' }
  const session = {
    pages: { list: async () => [{ ...page, title: 'word '.repeat(4_000) }] },
  }
  const browserMcp = new BrowserMcpModule({
    version: '0',
    browserSession: session,
    conversationRuns: runs,
  } as never)
  const app = new Hono().route('/mcp', createMcpRoutes({ browserMcp } as never))
  const mcp = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: app.fetch })
  let saved: UIMessage[] = []
  const service = new ChatService({
    sessionStore: new SessionStore(),
    conversationRuns: runs,
    browserMcp,
    serverPort: mcp.port,
    ...(!isRealClock && { outageClock }),
    browser: {
      resolveTabIds: async () => new Map(),
      listPages: async () => [],
    },
    conversationStore: {
      get: async () =>
        saved.length > 0 ? { messages: saved, targetType: 'browseros' } : null,
      save: async ({ messages }: { messages: UIMessage[] }) => {
        saved = structuredClone(messages)
      },
    },
    runStates: {
      begin: async () => {},
      saveProgress: async () => {},
      delete: async () => {},
      get: async () => undefined,
    },
    memory: { retrieve: async () => undefined, learn: async () => {} },
  } as never)
  const conversationId = crypto.randomUUID()
  cleanups.push(async () => {
    await service.deleteSession(conversationId)
    await model.stop(true)
    await mcp.stop(true)
  })
  const send = async (message: string) => {
    const response = await service.processMessage(
      {
        target: { type: 'browseros', providerId: 'p' },
        provider: 'openai-compatible',
        model: 'm',
        apiKey: 'fake-key',
        baseUrl: `http://127.0.0.1:${model.port}/v1`,
        contextWindowSize,
        conversationId,
        message,
        messageId: crypto.randomUUID(),
        persist: true,
        memoryEnabled: false,
        origin: 'sidepanel',
        isScheduledTask: false,
        accessMode: 'full',
      } as never,
      new AbortController().signal,
    )
    const chunks = (await response.text())
      .split('\n')
      .filter((line) => line.startsWith('data: {'))
      .map((line) => JSON.parse(line.slice(6)))
    return {
      text: chunks.map(({ delta }) => delta ?? '').join(''),
      errors: chunks.flatMap(({ type, errorText }) =>
        type === 'error' ? [JSON.parse(errorText).error] : [],
      ),
    }
  }
  /** The saved chat, in short. */
  const chat = () =>
    saved.map(({ role, parts }) => {
      const said = parts.map((part) => {
        if (part.type === 'text') return part.text
        return part.type === 'step-start' ? '' : '[tool]'
      })
      return `${role}: ${said.join('')}`
    })
  const stop = () => service.stop(conversationId)
  return { calls, waits, send, stop, chat }
}

describe.if(isolated)('a chat the model finds too long', () => {
  /** A model with room for `limit` tokens, which says so in its refusal. */
  const withLimit =
    (limit: number, message: string, script: (call: Call) => Reply) =>
    (call: Call) =>
      call.body.length / 4 > limit ? refusal(400, message) : script(call)

  for (const [name, message] of [
    [
      'the limit is named',
      "This model's maximum context length is 90,000 tokens. However, your messages resulted in 95,012 tokens.",
    ],
    ['no limit is named', 'Your input exceeds the context window.'],
  ] as const) {
    it(`shortens itself and finishes the job when ${name}`, async () => {
      let steps = 0
      const chat = openChat(
        withLimit(90_000, message, () =>
          ++steps <= 25 ? { tool: true } : { text: 'finished' },
        ),
      )
      const reply = await chat.send('LONG-JOB')

      expect(reply).toEqual({ text: 'finished', errors: [] })
      expect(chat.calls.at(-1)?.body).toContain('LONG-JOB')
      // Refused once, and never again.
      expect(chat.calls).toHaveLength(27)
      expect((await chat.send('hello')).text).toBe('finished')
      expect(chat.calls).toHaveLength(28)
    }, 30_000)
  }

  it('says what is wrong when the message alone is too long, and stays usable', async () => {
    const chat = openChat(
      withLimit(40_000, 'prompt is too long: 1 tokens > 40000 maximum', () => ({
        text: 'hi',
      })),
    )
    expect((await chat.send('hello')).text).toBe('hi')

    const { text, errors } = await chat.send('word '.repeat(60_000))
    expect(text).toBe('')
    expect(errors).toHaveLength(1)
    expect(errors[0].title).toBe('Conversation too long')
    expect(errors[0].message).toContain('smaller parts')
    expect(chat.calls.length).toBeLessThan(10)

    expect(await chat.send('and now?')).toEqual({ text: 'hi', errors: [] })
  }, 30_000)
})

describe.if(isolated)('a provider that is busy or out of reach', () => {
  const RETRY = { status: 429, headers: { 'retry-after': '65' } }
  const limited = () =>
    Response.json({ error: { message: 'Rate limit reached' } }, RETRY)

  it('is waited out in the middle of a job, with one quiet line', async () => {
    const chat = openChat(({ n }) => {
      if (n === 0) return { tool: true }
      return n < 4 ? limited() : { text: 'finished' }
    })
    const { text, errors } = await chat.send('LONG-JOB')
    expect(errors).toEqual([])
    expect(chat.waits).toEqual([65, 65, 65])
    expect(text.trim()).toMatch(
      /^The model provider is busy\. Roo goes on by itself at \d\d:\d\d(, \d\d:\d\d){2}finished\.$/,
    )
    // The job went on where it was: its step was not taken a second time, and
    // the saved chat does not keep what is over.
    expect(chat.chat()).toEqual(['user: LONG-JOB', 'assistant: [tool]finished'])
  }, 20_000)

  it('is waited out for some minutes, then the error shows', async () => {
    const chat = openChat(() => refusal(529, 'Overloaded'))
    const { errors } = await chat.send('hello')
    expect(errors.map(({ code }) => code)).toEqual(['provider_unavailable'])
    const minutes = chat.waits.reduce((sum, wait) => sum + wait, 0) / 60
    expect(minutes).toBeGreaterThanOrEqual(10)
    expect(minutes).toBeLessThan(12)
    expect(chat.calls.length).toBeLessThan(20)
  }, 20_000)

  it('shows at once what no wait can cure', async () => {
    for (const [status, message, code] of [
      [401, 'Invalid key', 'auth_failed'],
      [429, 'insufficient_quota', 'quota_exceeded'],
    ] as const) {
      const chat = openChat(() => refusal(status, message))
      const { errors } = await chat.send('hello')
      expect(errors.map((error) => error.code)).toEqual([code])
      expect(chat.calls).toHaveLength(1)
      expect(chat.waits).toEqual([])
    }
  }, 20_000)

  it('ends the wait at once on Stop', async () => {
    let asked = () => {}
    const waiting = new Promise<void>((resolve) => {
      asked = resolve
    })
    const chat = openChat(
      () => {
        asked()
        return limited()
      },
      { isRealClock: true },
    )
    const reply = chat.send('hello')
    await waiting
    await Bun.sleep(50)
    const begun = Date.now()
    await chat.stop()
    await reply
    expect(Date.now() - begun).toBeLessThan(1_000)
    expect(chat.calls).toHaveLength(1)
  }, 20_000)

  it('does not leave a half text standing several times', async () => {
    const chat = openChat(({ n }) =>
      n < 3 ? { cutAfter: 'Wor' } : { text: 'World, done' },
    )
    expect(await chat.send('hello')).toEqual({
      text: 'World, done',
      errors: [],
    })
    expect(chat.chat()).toEqual([
      'user: hello',
      expect.stringContaining('user: Your previous reply was cut off'),
      'assistant: World, done',
    ])
  }, 20_000)
})

describe.if(isolated)('a reply that is empty or cut off', () => {
  const EMPTY = { text: '' }

  it('goes on by itself after an empty reply in the middle of a job', async () => {
    const chat = openChat(({ n }) => {
      if (n === 0) return { tool: true }
      return n < 3 ? EMPTY : { text: 'finished' }
    })
    expect(await chat.send('LONG-JOB')).toEqual({
      text: 'finished',
      errors: [],
    })
    expect(chat.calls).toHaveLength(4)
    expect(chat.calls[2]?.asked).toContain('Your previous reply was empty')
    // Its step was not taken a second time.
    expect(
      chat
        .chat()
        .join('\n')
        .match(/\[tool\]/g),
    ).toHaveLength(1)
    expect((await chat.send('hello')).text).toBe('finished')
  }, 20_000)

  it('asks once more when the first reply is empty', async () => {
    const chat = openChat(({ n }) => (n === 0 ? EMPTY : { text: 'hi' }))
    expect(await chat.send('hello')).toEqual({ text: 'hi', errors: [] })
    expect(chat.calls).toHaveLength(2)
    expect(chat.chat()).toEqual(['user: hello', 'assistant: hi'])
  }, 20_000)

  it('goes on where the length limit cut it off', async () => {
    const chat = openChat(({ n }) =>
      n === 0 ? { text: 'One, two', finish: 'length' } : { text: ', three' },
    )
    expect(await chat.send('count')).toEqual({
      text: 'One, two, three',
      errors: [],
    })
    expect(chat.calls[1]?.asked).toContain('hit the length limit')
  }, 20_000)

  it('stops after two more tries, and says so', async () => {
    const silent = openChat(({ n }) => (n % 2 === 0 ? { tool: true } : EMPTY))
    const { text, errors } = await silent.send('LONG-JOB')
    expect(errors).toEqual([])
    expect(text).toContain('Send “continue” to let it go on.')
    expect(silent.calls).toHaveLength(6)
    expect(silent.chat().at(-1)).toContain('Send “continue”')

    const cut = openChat(() => ({ text: 'more', finish: 'length' }))
    await cut.send('count')
    expect(cut.calls).toHaveLength(3)

    const empty = openChat(() => EMPTY)
    await empty.send('hello')
    expect(empty.calls).toHaveLength(3)
  }, 20_000)
})
