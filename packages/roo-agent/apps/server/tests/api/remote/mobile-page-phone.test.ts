/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * The phone page's targets, pairing, questions and choices, run against its
 * real scripts in a DOM without a browser.
 */

import { describe, expect, it } from 'bun:test'
import { parseHTML } from 'linkedom'
import { REMOTE_MOBILE_PAGE } from '../../../src/api/remote/mobile-page'
import { matchesUserHistorySearch } from '../../../src/lib/conversations/conversation-search'

const CHAT = '4a815af8-7555-4d65-b789-3be98f567a2d'
const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

function message(
  id: string,
  role: 'user' | 'assistant',
  text: string,
  metadata?: unknown,
) {
  return {
    id,
    role,
    parts: [{ type: 'text', text }],
    ...(metadata !== undefined && { metadata }),
  }
}

async function openPhone(
  options: {
    chat?: 'saved' | 'new'
    search?: string
    token?: string | null
    blockTargets?: boolean
    rejectToken?: boolean
    modelId?: string
  } = {},
) {
  const server = {
    messages: [message('u1', 'user', 'hi'), message('a1', 'assistant', 'yes?')],
    runId: undefined as string | undefined,
    stream: '' as string | ReadableStream<Uint8Array>,
    agents: [
      { id: 'agent-1', name: 'Agent One', type: 'claude', modelId: 'm-one' },
    ],
    providers: [{ id: 'p1', kind: 'llm', name: 'Roo Model', modelId: 'r-one' }],
    models: [
      { id: 'm-one', name: 'M One' },
      { id: 'm-two', name: 'M Two' },
    ],
    blockTargets: options.blockTargets ?? false,
    rejectToken: options.rejectToken ?? false,
    modelId: options.modelId ?? 'm-one',
    asks: [] as Array<Record<string, unknown>>,
    answers: [] as Array<Record<string, unknown>>,
    sent: [] as Array<Record<string, unknown>>,
    calls: [] as string[],
    steer: undefined as Promise<Response> | undefined,
    failSearch: false,
  }
  const conversation = () => ({
    id: CHAT,
    targetType: 'claude',
    agentId: 'agent-1',
    modelId: server.modelId,
    lastUserMessage: 'hi',
    lastMessagedAt: 1,
    messages: server.messages,
  })
  const fetch = async (url: string, init: RequestInit = {}) => {
    server.calls.push(`${init.method ?? 'GET'} ${url}`)
    const path = url.replace('/remote/api', '')
    const headers = init.headers as Record<string, string> | undefined
    if (server.rejectToken && headers?.authorization) {
      return Response.json({ error: 'pairing required' }, { status: 401 })
    }
    if (init.method === 'POST') {
      if (path === '/chat') {
        server.sent.push(JSON.parse(String(init.body)))
        return new Response(server.stream as BodyInit)
      }
      if (path === '/remote/pair') {
        return Response.json({ token: 'new-token' })
      }
      if (path.endsWith('/steer') && server.steer) return server.steer
      if (path.includes('/answer')) {
        server.answers.push(JSON.parse(String(init.body)))
        return Response.json({ ok: true })
      }
      return Response.json({})
    }
    if (path === '/agents') {
      if (server.blockTargets) throw new TypeError('Failed to fetch')
      return Response.json({ agents: server.agents })
    }
    if (path === '/providers') {
      if (server.blockTargets) throw new TypeError('Failed to fetch')
      return Response.json({ providers: server.providers })
    }
    if (path.startsWith('/agents/') && path.endsWith('/models')) {
      return Response.json({ models: server.models })
    }
    if (path === '/ask-user/pending') {
      return Response.json({ requests: server.asks })
    }
    if (path.indexOf('/conversations?') === 0) {
      if (server.failSearch) throw new TypeError('Failed to fetch')
      const query = new URLSearchParams(path.split('?')[1]).get('q') ?? ''
      const matches = matchesUserHistorySearch(
        {
          id: CHAT,
          messages: server.messages,
          updatedAt: 1,
          lastMessagedAt: 1,
        },
        query,
      )
      return Response.json({
        conversations: matches ? [conversation()] : [],
      })
    }
    if (path === '/conversations') {
      return Response.json({ conversations: [conversation()] })
    }
    if (path === `/conversations/${CHAT}`) {
      return Response.json({ conversation: conversation() })
    }
    if (path === `/chat/${CHAT}/state`) {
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
    if (path === '/chat/runs') {
      return Response.json({ conversationIds: server.runId ? [CHAT] : [] })
    }
    if (path.endsWith('/access-mode')) {
      return Response.json({ accessMode: 'full' })
    }
    return Response.json({})
  }

  const { window, document, HTMLElement } = parseHTML(REMOTE_MOBILE_PAGE)
  let activeElement = document.body
  Object.defineProperty(document, 'activeElement', {
    get: () => activeElement,
    configurable: true,
  })
  HTMLElement.prototype.focus = function () {
    activeElement = this
  }
  const stored = new Map<string, string>()
  if (options.token !== null) {
    stored.set('bos.remote.token', options.token ?? 'fake-token')
  }
  const ticks: Array<() => void> = []
  const globals: Record<string, unknown> = {
    window,
    document,
    fetch,
    localStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    },
    location: { search: options.search ?? '', pathname: '/remote' },
    history: { replaceState: () => {} },
    navigator: {},
    confirm: () => true,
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
  const click = async (selector: string) => {
    const element = document.querySelector(selector)
    if (!element) throw new Error(`No ${selector}`)
    element.dispatchEvent(new window.Event('click', { bubbles: true }))
    await settle()
  }
  if ((options.chat ?? 'saved') === 'saved') {
    await click(`[data-conv="${CHAT}"]`)
  }
  const input = document.getElementById('input') as HTMLTextAreaElement
  const text = (id: string) => document.getElementById(id)?.textContent ?? ''
  return {
    server,
    stored,
    window,
    document,
    input,
    click,
    thread: () => text('messages'),
    error: () => text('chatErr'),
    targets: () => text('targetList'),
    header: () => text('chatSub'),
    tick: async () => {
      for (const run of ticks) run()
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

describe('a phone that was removed on the computer', () => {
  it('tells the computer to forget this phone when unpaired', async () => {
    const phone = await openPhone()
    await phone.click('#menuBtn')
    await phone.click('#unpair')
    expect(phone.stored.get('bos.remote.token')).toBeUndefined()
    expect(phone.server.calls).toContain('POST /remote/unpair')
    expect(
      phone.document.getElementById('pairView')?.classList.contains('hidden'),
    ).toBe(false)
  })

  it('fills a newly scanned code on the first scan', async () => {
    const phone = await openPhone({
      chat: 'new',
      search: '?code=123456',
      rejectToken: true,
    })
    expect(
      phone.document.getElementById('pairView')?.classList.contains('hidden'),
    ).toBe(false)
    expect(
      (phone.document.getElementById('pairCode') as HTMLInputElement).value,
    ).toBe('123456')
    expect(phone.document.getElementById('pairErr')?.textContent).toBe('')
  })

  it('keeps the stored pairing until a new code is accepted', async () => {
    const phone = await openPhone({
      chat: 'new',
      search: '?code=123456',
    })
    expect(
      phone.document.getElementById('pairView')?.classList.contains('hidden'),
    ).toBe(false)
    expect(phone.stored.get('bos.remote.token')).toBe('fake-token')
  })
})

describe('the phone target list', () => {
  it('loads agents and models again after a failed start and when the picker opens', async () => {
    const phone = await openPhone({ chat: 'new', blockTargets: true })
    expect(phone.targets()).not.toContain('Agent One')

    phone.server.blockTargets = false
    await phone.send('hello')
    expect(phone.server.sent).toHaveLength(1)

    phone.server.agents.push({
      id: 'agent-2',
      name: 'Agent Two',
      type: 'codex',
      modelId: 'm-two',
    })
    await phone.tick()
    await phone.click('#titleBtn')
    expect(phone.targets()).toContain('Agent Two')
  })
})

describe('what a chat remembers about its model', () => {
  it('does not give another agent’s model to the chat’s own agent', async () => {
    const phone = await openPhone()
    phone.server.agents.push({
      id: 'agent-2',
      name: 'Agent Two',
      type: 'codex',
      modelId: 'm-two',
    })
    await phone.click('#titleBtn')
    await phone.click('[data-target="a:agent-2"]')
    await phone.click('[data-model="m-two"]')
    await phone.click('#sheetDone')
    await phone.click('#newBtn')
    await phone.click(`[data-conv="${CHAT}"]`)
    expect(phone.header()).toContain('Agent One')
    expect(phone.header()).toContain('M One')

    await phone.send('hello')
    expect(phone.server.sent[0]).toMatchObject({
      target: { agentId: 'agent-1' },
      modelId: 'm-one',
    })
  })

  it('keeps a chat’s pinned model after looking at a Roo model', async () => {
    const phone = await openPhone({ modelId: 'm-two' })
    await phone.click('#titleBtn')
    await phone.click('[data-target="p:p1"]')
    await phone.click('#sheetDone')
    await phone.click('#newBtn')
    await phone.click(`[data-conv="${CHAT}"]`)
    expect(phone.header()).toContain('M Two')
  })
})

describe('a chat whose agent was deleted', () => {
  const other = (id: string, type: string) => ({
    id,
    name: `Name of ${id}`,
    type,
    modelId: 'm-two',
  })
  const reopen = (phone: Awaited<ReturnType<typeof openPhone>>) =>
    phone.click(`[data-conv="${CHAT}"]`)

  it('goes on with another agent of the same kind', async () => {
    const phone = await openPhone({ chat: 'new' })
    phone.server.agents = [
      other('codex-1', 'codex'),
      other('claude-2', 'claude'),
    ]
    await phone.tick()
    await reopen(phone)
    expect(phone.header()).toContain('Name of claude-2')

    await phone.send('hello')
    expect(phone.server.sent).toHaveLength(1)
    expect(phone.server.sent[0]).toMatchObject({
      conversationId: CHAT,
      target: { type: 'claude', agentId: 'claude-2' },
    })
    // The deleted agent's model is not the new one's.
    expect(phone.server.sent[0]?.modelId).toBeUndefined()
  })

  it('goes on in a chat that is open when the agent is deleted', async () => {
    const phone = await openPhone()
    phone.server.agents = [other('claude-2', 'claude')]
    await phone.tick()
    await phone.send('hello')
    expect(phone.server.sent[0]).toMatchObject({
      target: { type: 'claude', agentId: 'claude-2' },
    })
  })

  it('takes the one picked last on this phone', async () => {
    const phone = await openPhone({ chat: 'new' })
    phone.server.agents = [
      other('claude-2', 'claude'),
      other('claude-3', 'claude'),
    ]
    await phone.tick()
    await phone.click('#titleBtn')
    await phone.click('[data-target="a:claude-3"]')
    await phone.click('#sheetDone')
    await reopen(phone)
    await phone.send('hello')
    expect(phone.server.sent[0]).toMatchObject({
      target: { agentId: 'claude-3' },
    })
  })

  it('asks who should go on when none of its kind is left', async () => {
    const phone = await openPhone({ chat: 'new' })
    phone.server.agents = [other('codex-1', 'codex')]
    await phone.tick()
    await reopen(phone)
    await phone.send('hello')
    expect(phone.server.sent).toEqual([])
    expect(phone.error()).toContain('Choose who should run this chat')
    expect(phone.input.value).toBe('hello')
  })

  it('keeps an agent that was only added after the list was read', async () => {
    const phone = await openPhone({ chat: 'new' })
    const own = phone.server.agents
    phone.server.agents = [other('claude-2', 'claude')]
    await phone.tick()
    phone.server.agents = [other('claude-2', 'claude'), ...own]
    await reopen(phone)
    await phone.send('hello')
    expect(phone.server.sent[0]).toMatchObject({
      target: { agentId: 'agent-1' },
      modelId: 'm-one',
    })
  })
})

describe('notes Roo writes itself', () => {
  it('do not appear as messages the user wrote', async () => {
    const phone = await openPhone()
    phone.server.messages = [
      message('u1', 'user', 'hi'),
      message(
        'n1',
        'user',
        'Your previous reply was cut off by a temporary model provider error.',
        { turnContinued: true },
      ),
      message('a1', 'assistant', 'Done'),
    ]
    await phone.click(`[data-conv="${CHAT}"]`)
    expect(phone.thread()).toContain('hi')
    expect(phone.thread()).toContain('Done')
    expect(phone.thread()).not.toContain('cut off')

    phone.server.messages = [
      message('n2', 'user', 'A run was interrupted by a restart.', {
        runResumed: true,
        request: 'book a table',
      }),
      message('a2', 'assistant', 'Booked'),
    ]
    await phone.click(`[data-conv="${CHAT}"]`)
    expect(phone.thread()).toContain('book a table')
    expect(phone.thread()).toContain('Booked')
    expect(phone.thread()).not.toContain('interrupted by a restart')
  })
})

describe('searching conversations on the phone', () => {
  it('finds a chat by a message other than its last one', async () => {
    const phone = await openPhone()
    phone.server.messages = [
      message('u1', 'user', 'Lisbon hotels'),
      message('a1', 'assistant', 'Try the Alfama'),
      message('u2', 'user', 'thanks'),
    ]
    await phone.click('#menuBtn')
    const search = phone.document.getElementById('search') as HTMLInputElement
    const type = (text: string) => {
      search.value = text
      search.dispatchEvent(new phone.window.Event('input', { bubbles: true }))
    }
    const row = () =>
      phone.document.querySelector(`#drawerList [data-conv="${CHAT}"]`)
    for (const text of ['l', 'lis', 'lisbon']) type(text)
    // Not "No conversations match." before the computer has looked.
    expect(phone.document.getElementById('drawerList')?.textContent).toBe(
      'Searching…',
    )
    await new Promise((resolve) => setTimeout(resolve, 320))
    // One look through the whole history, not one for each letter.
    expect(
      phone.server.calls.filter((call) => call.includes('/conversations?')),
    ).toEqual(['GET /remote/api/conversations?q=lisbon'])
    expect(row()).not.toBeNull()

    type('hotels  lisbon')
    await new Promise((resolve) => setTimeout(resolve, 320))
    expect(row()).not.toBeNull()

    // The answer to the last search says nothing about the next one.
    type('zebra')
    expect(row()).toBeNull()
    await new Promise((resolve) => setTimeout(resolve, 320))
    expect(phone.document.getElementById('drawerList')?.textContent).toBe(
      'No conversations match.',
    )
  })
})

describe('a search the computer did not answer', () => {
  it('says that only titles were searched', async () => {
    const phone = await openPhone()
    phone.server.failSearch = true
    await phone.click('#menuBtn')
    const search = phone.document.getElementById('search') as HTMLInputElement
    const type = async (text: string) => {
      search.value = text
      search.dispatchEvent(new phone.window.Event('input', { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 320))
      return phone.document.getElementById('drawerList')?.textContent
    }
    expect(await type('hi')).toContain('Only titles were searched')
    expect(await type('lisbon')).not.toContain('No conversations match.')
    const row = () =>
      phone.document.querySelector(`#drawerList [data-conv="${CHAT}"]`)
    await type('i  h')
    expect(row()).not.toBeNull()
    await type('hi there')
    expect(row()).toBeNull()

    phone.server.failSearch = false
    expect(await type('hi')).not.toContain('Only titles were searched')
  })
})

describe('unfinished messages on the phone', () => {
  it('keeps each chat’s draft apart instead of carrying it to another chat', async () => {
    const phone = await openPhone()
    phone.input.value = 'secret draft for this chat'
    phone.input.dispatchEvent(
      new phone.window.Event('input', { bubbles: true }),
    )

    await phone.click('#newBtn')
    expect(phone.input.value).toBe('')
    phone.input.value = 'draft for the new chat'
    phone.input.dispatchEvent(
      new phone.window.Event('input', { bubbles: true }),
    )

    await phone.click(`[data-conv="${CHAT}"]`)
    expect(phone.input.value).toBe('secret draft for this chat')

    // An unsent new chat is not in the list, so New chat is the way back.
    await phone.click('#newBtn')
    expect(phone.input.value).toBe('draft for the new chat')
  })

  it('does not bring back a new chat’s draft that was sent', async () => {
    const phone = await openPhone({ chat: 'new' })
    phone.input.value = 'plan my trip'
    await phone.click(`[data-conv="${CHAT}"]`)
    await phone.click('#newBtn')
    await phone.send(phone.input.value)
    expect(phone.server.sent).toHaveLength(1)

    await phone.click('#newBtn')
    expect(phone.input.value).toBe('')
  })

  it('gives a message that could not be added back to its own chat', async () => {
    const phone = await openPhone()
    phone.server.runId = 'run-1'
    phone.server.stream = new ReadableStream()
    await phone.click(`[data-conv="${CHAT}"]`)
    let answer = (_response: Response) => {}
    phone.server.steer = new Promise((resolve) => {
      answer = resolve
    })
    await phone.send('only for this chat')
    await phone.click('#newBtn')
    answer(Response.json({ error: 'finished' }, { status: 409 }))
    await settle()
    expect(phone.input.value).toBe('')
    expect(phone.error()).toContain('in that chat’s box')

    await phone.click(`[data-conv="${CHAT}"]`)
    expect(phone.input.value).toBe('only for this chat')
  })

  it('keeps what is typed when the phone has to be paired again', async () => {
    const phone = await openPhone()
    phone.input.value = 'not sent yet'
    phone.server.rejectToken = true
    await phone.tick()
    phone.server.rejectToken = false
    const code = phone.document.getElementById('pairCode') as HTMLInputElement
    code.value = '123456'
    phone.document
      .getElementById('pairForm')
      ?.dispatchEvent(new phone.window.Event('submit', { cancelable: true }))
    await settle()
    expect(phone.stored.get('bos.remote.token')).toBe('new-token')
    expect(phone.input.value).toBe('not sent yet')
  })
})

describe('questions on the phone', () => {
  it('sends the note typed on a card along with the clicked choice', async () => {
    const phone = await openPhone()
    phone.server.asks = [
      {
        id: 'ask-1',
        kind: 'question',
        question: 'Which size?',
        choices: ['S', 'M'],
        conversationId: CHAT,
      },
    ]
    await phone.tick()
    const area = phone.document.querySelector(
      '.ask[data-id="ask-1"] textarea',
    ) as HTMLTextAreaElement
    area.value = 'M, but in blue'
    area.dispatchEvent(new phone.window.Event('input', { bubbles: true }))
    await phone.click('.ask[data-id="ask-1"] button[data-choice="M"]')
    expect(phone.server.answers).toEqual([
      { choice: 'M', text: 'M, but in blue' },
    ])
  })

  it('keeps a half-typed answer and focus when the list refreshes', async () => {
    const phone = await openPhone()
    phone.server.asks = [
      {
        id: 'ask-1',
        kind: 'question',
        question: 'Which time?',
        conversationId: CHAT,
      },
    ]
    await phone.tick()
    const area = phone.document.querySelector(
      '.ask[data-id="ask-1"] textarea',
    ) as HTMLTextAreaElement
    expect(area).toBeTruthy()
    area.value = 'The 9 am one, aisle seat'
    area.dispatchEvent(new phone.window.Event('input', { bubbles: true }))
    area.focus()

    phone.server.asks.push({
      id: 'ask-2',
      kind: 'question',
      question: 'Second question?',
      conversationId: CHAT,
    })
    await phone.tick()
    const kept = phone.document.querySelector(
      '.ask[data-id="ask-1"] textarea',
    ) as HTMLTextAreaElement
    expect(kept.value).toBe('The 9 am one, aisle seat')
    expect(phone.document.activeElement).toBe(kept)

    await phone.click('#newBtn')
    await phone.tick()
    const afterNew = phone.document.querySelector(
      '.ask[data-id="ask-1"] textarea',
    ) as HTMLTextAreaElement
    expect(afterNew.value).toBe('The 9 am one, aisle seat')
  })
})
