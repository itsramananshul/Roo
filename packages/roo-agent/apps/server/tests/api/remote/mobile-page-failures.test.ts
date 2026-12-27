/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * What the phone page keeps when a message or a run fails: its real scripts,
 * in a DOM without a browser, against a scripted server.
 */

import { describe, expect, it } from 'bun:test'
import { parseHTML } from 'linkedom'
import { REMOTE_MOBILE_PAGE } from '../../../src/api/remote/mobile-page'

const CHAT = '4a815af8-7555-4d65-b789-3be98f567a2d'
const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

interface Message {
  id: string
  role: 'user' | 'assistant'
  parts: { type: 'text'; text: string }[]
}
const message = (id: string, role: Message['role'], text: string): Message => ({
  id,
  role,
  parts: [{ type: 'text', text }],
})

/** Opens the page on a paired phone, in a saved chat or in a new one. */
async function openPhone(chat: 'saved' | 'new' = 'saved') {
  const server = {
    messages: [message('u1', 'user', 'hi'), message('a1', 'assistant', 'yes?')],
    runId: undefined as string | undefined,
    stream: '' as string | ReadableStream<Uint8Array>,
    stateGate: null as Promise<void> | null,
    offline: false,
    /** Answers POST /chat and /steer. */
    post: (_text: string): Response => new Response('data: [DONE]\n\n'),
  }
  const fetch = async (url: string, init: RequestInit = {}) => {
    if (server.offline) throw new TypeError('Failed to fetch')
    const path = url.replace('/remote/api', '')
    if (init.method === 'POST') {
      return server.post(JSON.parse(String(init.body)).message)
    }
    if (path === '/conversations') {
      return Response.json({
        conversations: [
          {
            id: CHAT,
            targetType: 'browseros',
            providerId: 'p1',
            lastUserMessage: 'hi',
            lastMessagedAt: 1,
          },
        ],
      })
    }
    if (path === '/providers') {
      return Response.json({
        providers: [{ id: 'p1', name: 'Model', modelId: 'm' }],
      })
    }
    if (path === '/chat/runs') {
      return Response.json({ conversationIds: server.runId ? [CHAT] : [] })
    }
    if (path === `/chat/${CHAT}/state`) {
      if (server.stateGate) await server.stateGate
      return Response.json({
        status: server.runId ? 'running' : 'idle',
        runId: server.runId,
        messages: server.messages,
      })
    }
    if (path.startsWith(`/chat/${CHAT}/stream`)) {
      server.runId = undefined
      return new Response(server.stream as BodyInit)
    }
    return Response.json({})
  }

  const { window, document } = parseHTML(REMOTE_MOBILE_PAGE)
  const stored = new Map([
    ['bos.remote.token', 'fake-token'],
    ['roo.remote.target', 'p:p1'],
  ])
  const ticks: (() => void)[] = []
  const globals: Record<string, unknown> = {
    window,
    document,
    fetch,
    localStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    },
    location: { search: '', pathname: '/remote' },
    history: { replaceState: () => {} },
    navigator: {},
    getComputedStyle: () => ({}),
    requestAnimationFrame: (run: () => void) => setTimeout(run, 0),
    setInterval: (run: () => void) => ticks.push(run),
  }
  Object.assign(window, { matchMedia: () => ({ matches: false }) })
  const scripts = [...document.querySelectorAll('script')]
    .map((script) => script.textContent)
    .join('\n;')
  new Function(...Object.keys(globals), scripts)(...Object.values(globals))
  await settle()
  if (chat === 'saved') {
    document
      .querySelector(`[data-conv="${CHAT}"]`)
      ?.dispatchEvent(new window.Event('click', { bubbles: true }))
    await settle()
  }
  const input = document.getElementById('input') as HTMLTextAreaElement
  const text = (id: string) => document.getElementById(id)?.textContent ?? ''
  return {
    server,
    input,
    error: () => text('chatErr'),
    thread: () => text('messages'),
    title: () => text('chatTitle'),
    /** The page's own timers go off once. */
    tick: () => {
      for (const run of ticks) run()
      return settle()
    },
    liveBubbles: () => document.querySelectorAll('.msg.live').length,
    emptyShown: () =>
      !document.getElementById('empty')?.classList.contains('hidden'),
    openSaved: async () => {
      document
        .querySelector(`[data-conv="${CHAT}"]`)
        ?.dispatchEvent(new window.Event('click', { bubbles: true }))
      await settle()
    },
    send: async (value: string) => {
      input.value = value
      document
        .getElementById('composer')
        ?.dispatchEvent(new window.Event('submit', { cancelable: true }))
      await settle()
    },
  }
}

const refusal = (status: number, error: string) =>
  Response.json({ error }, { status })

describe('a message the phone could not send', () => {
  it('goes back in the box when the connection fails', async () => {
    const phone = await openPhone()
    phone.server.post = () => {
      throw new TypeError('Failed to fetch')
    }
    await phone.send('book the table')
    expect(phone.input.value).toBe('book the table')
    expect(phone.error()).toContain('Failed to fetch')
    expect(phone.thread()).not.toContain('book the table')
  })

  it('goes back in the box when the computer refuses it', async () => {
    const phone = await openPhone()
    phone.server.post = () => refusal(409, 'An agent turn is already running')
    await phone.send('book the table')
    expect(phone.input.value).toBe('book the table')
    expect(phone.error()).toContain('An agent turn is already running')
  })

  it('leaves a new chat new', async () => {
    const phone = await openPhone('new')
    phone.server.post = () => refusal(400, 'Invalid chat request')
    await phone.send('book the table')
    expect(phone.input.value).toBe('book the table')
    expect(phone.title()).toBe('New chat')
  })

  it('keeps what was typed while it was on its way', async () => {
    const phone = await openPhone()
    phone.server.post = () => {
      phone.input.value = 'for two'
      throw new TypeError('Failed to fetch')
    }
    await phone.send('book the table')
    expect(phone.input.value).toBe('book the table\n\nfor two')
  })

  it('stays sent when only the answer was lost', async () => {
    const phone = await openPhone()
    phone.server.post = (text) => {
      phone.server.messages.push(message('u2', 'user', text))
      throw new TypeError('Failed to fetch')
    }
    await phone.send('book the table')
    expect(phone.input.value).toBe('')
    expect(phone.error()).toBe('')
    expect(phone.thread()).toContain('book the table')
  })

  it('does not stay in the box once it was sent', async () => {
    const phone = await openPhone()
    phone.server.post = (text) => {
      phone.server.messages.push(message('u2', 'user', text))
      return new Response('data: [DONE]\n\n')
    }
    await phone.send('book the table')
    expect(phone.input.value).toBe('')
    expect(phone.thread()).toContain('book the table')
  })
})

describe('a run that failed', () => {
  const chunks = (...events: object[]) =>
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')
  const failure = { type: 'error', errorText: 'Incorrect API key provided' }
  const count = (text: string, part: string) => text.split(part).length - 1

  it('keeps its error in the thread when there is no reply', async () => {
    const phone = await openPhone()
    phone.server.post = (text) => {
      phone.server.messages.push(message('u2', 'user', text))
      return new Response(chunks({ type: 'start', messageId: 'a2' }, failure))
    }
    await phone.send('book the table')
    expect(count(phone.thread(), failure.errorText)).toBe(1)
    expect(phone.thread().indexOf(failure.errorText)).toBeGreaterThan(
      phone.thread().indexOf('book the table'),
    )
  })

  it('shows a provider error envelope as a readable sentence', async () => {
    const phone = await openPhone()
    const envelope = JSON.stringify({
      error: {
        code: 'auth_failed',
        title: 'Authentication failed',
        message: 'Incorrect API key provided',
        retryable: false,
      },
    })
    phone.server.post = (text) => {
      phone.server.messages.push(message('u2', 'user', text))
      return new Response(
        chunks(
          { type: 'start', messageId: 'a2' },
          { type: 'error', errorText: envelope },
        ),
      )
    }
    await phone.send('book the table')
    expect(phone.thread()).toContain(
      'Authentication failed: Incorrect API key provided',
    )
    expect(phone.thread()).not.toContain('"error"')
  })

  it('keeps its error under the part of the reply that was stored', async () => {
    const phone = await openPhone()
    phone.server.post = (text) => {
      phone.server.messages.push(
        message('u2', 'user', text),
        message('a2', 'assistant', 'Looking'),
      )
      return new Response(
        chunks({ type: 'text-delta', id: 't', delta: 'Looking' }, failure),
      )
    }
    await phone.send('book the table')
    expect(count(phone.thread(), 'Looking')).toBe(1)
    expect(count(phone.thread(), failure.errorText)).toBe(1)
  })

  it('keeps the error of a run started on the computer until the chat goes on', async () => {
    const phone = await openPhone()
    phone.server.messages.push(message('u2', 'user', 'book the table'))
    phone.server.runId = 'r1'
    phone.server.stream = chunks(failure)
    await phone.tick()
    expect(count(phone.thread(), failure.errorText)).toBe(1)

    phone.server.messages.push(message('u3', 'user', 'try again'))
    phone.server.runId = 'r2'
    phone.server.stream = chunks({ type: 'text-delta', id: 't', delta: 'Done' })
    await phone.tick()
    expect(phone.thread()).toContain('try again')
    expect(phone.thread()).not.toContain(failure.errorText)
  })
})

describe('a running chat reopened on the phone', () => {
  const chunks = (...events: object[]) =>
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')
  const count = (text: string, part: string) => text.split(part).length - 1

  it('shows an earlier stored reply once when the run replays it', async () => {
    const phone = await openPhone()
    phone.server.messages = [
      message('u1', 'user', 'first'),
      message('a1', 'assistant', 'answer one'),
      message('u2', 'user', 'second'),
    ]
    phone.server.runId = 'r1'
    const encoder = new TextEncoder()
    phone.server.stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            chunks(
              { type: 'start', messageId: 'a1' },
              { type: 'text-start', id: 'txt-0' },
              { type: 'text-delta', id: 'txt-0', delta: 'answer one' },
              { type: 'text-end', id: 'txt-0' },
              { type: 'start', messageId: 'a2' },
              { type: 'text-start', id: 'txt-0' },
              { type: 'text-delta', id: 'txt-0', delta: 'answer two' },
            ),
          ),
        )
      },
    })
    await phone.tick()
    expect(count(phone.thread(), 'answer one')).toBe(1)
    expect(phone.thread()).toContain('answer two')
  })

  it('ignores an older refresh when the next message starts a run', async () => {
    const phone = await openPhone()
    let releaseState!: () => void
    phone.server.stateGate = new Promise<void>((resolve) => {
      releaseState = resolve
    })
    phone.server.post = () =>
      new Response(
        chunks(
          { type: 'start', messageId: 'a2' },
          { type: 'text-start', id: 't' },
          { type: 'text-delta', id: 't', delta: 'reply one' },
        ),
      )
    await phone.send('first')
    phone.server.runId = 'r2'
    phone.server.messages = [
      message('u1', 'user', 'hi'),
      message('a1', 'assistant', 'yes?'),
      message('u2', 'user', 'first'),
      message('a2', 'assistant', 'reply one'),
      message('u3', 'user', 'second'),
    ]
    phone.server.stream = new ReadableStream<Uint8Array>()
    phone.server.post = () => new Response(new ReadableStream<Uint8Array>())
    await phone.send('second')

    releaseState()
    await settle()
    expect(phone.liveBubbles()).toBe(1)
  })
})

describe('a reply picked up again after the connection returns', () => {
  const chunks = (...events: object[]) =>
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')

  it('clears the network error once the stream is followed again', async () => {
    const phone = await openPhone()
    phone.server.messages.push(message('u2', 'user', 'book the table'))
    phone.server.runId = 'r1'
    phone.server.stream = new ReadableStream({
      start(controller) {
        controller.error(new Error('network dropped'))
      },
    })
    await phone.tick()
    expect(phone.error()).not.toBe('')

    phone.server.runId = 'r2'
    phone.server.stream = chunks(
      { type: 'start', messageId: 'a2' },
      { type: 'text-start', id: 't' },
      { type: 'text-delta', id: 't', delta: 'Done' },
      { type: 'text-end', id: 't' },
    )
    await phone.tick()
    expect(phone.error()).toBe('')
  })
})

describe('a chat opened without a connection', () => {
  it('shows an error instead of an empty new chat and reloads when online', async () => {
    const phone = await openPhone()
    phone.server.offline = true
    await phone.openSaved()
    expect(phone.error()).not.toBe('')
    expect(phone.emptyShown()).toBe(false)

    phone.server.offline = false
    await phone.tick()
    expect(phone.thread()).toContain('yes?')
    expect(phone.emptyShown()).toBe(false)
  })
})
