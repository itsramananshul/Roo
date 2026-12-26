/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * The phone page's access mode: its real scripts, in a DOM without a browser,
 * against a scripted server that also takes picks made on the computer.
 */

import { describe, expect, it } from 'bun:test'
import { parseHTML } from 'linkedom'
import { REMOTE_MOBILE_PAGE } from '../../../src/api/remote/mobile-page'

const CHAT = '4a815af8-7555-4d65-b789-3be98f567a2d'
const TARGET = { type: 'browseros', providerId: 'p1' }

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

/** Opens the page on a paired phone that last used the chat in `phoneMode`. */
async function openPhone(phoneMode: string, chatMode: string | null) {
  const server = {
    mode: chatMode,
    refuse: false,
    running: false,
    sent: [] as { accessMode?: string }[],
  }
  const conversation = () => ({
    id: CHAT,
    targetType: TARGET.type,
    providerId: TARGET.providerId,
    lastUserMessage: 'book it',
    lastMessagedAt: 1,
    accessMode: server.mode ?? undefined,
    messages: [
      { id: 'u', role: 'user', parts: [{ type: 'text', text: 'book it' }] },
    ],
  })
  const fetch = async (url: string, init: RequestInit = {}) => {
    const path = url.replace('/remote/api', '')
    if (path === `/chat/${CHAT}/access-mode`) {
      if (server.refuse) return new Response('{}', { status: 500 })
      if (init.method === 'PUT') {
        server.mode = JSON.parse(String(init.body)).accessMode
      }
      return Response.json({ accessMode: server.mode })
    }
    if (path === '/chat') {
      server.sent.push(JSON.parse(String(init.body)))
      return new Response('data: [DONE]\n\n')
    }
    if (path === '/conversations') {
      return Response.json({ conversations: [conversation()] })
    }
    if (path === `/conversations/${CHAT}`) {
      return Response.json({ conversation: conversation() })
    }
    if (path === '/providers') {
      return Response.json({
        providers: [{ id: 'p1', name: 'Model', modelId: 'm' }],
      })
    }
    if (path === '/chat/runs') {
      return Response.json({ conversationIds: server.running ? [CHAT] : [] })
    }
    return Response.json({})
  }

  const { window, document } = parseHTML(REMOTE_MOBILE_PAGE)
  const stored = new Map([
    ['bos.remote.token', 'fake-token'],
    ['roo.remote.access', phoneMode],
    ['roo.remote.choices', JSON.stringify({ [CHAT]: { access: phoneMode } })],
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

  const click = (selector: string) => {
    const element = document.querySelector(selector)
    if (!element) throw new Error(`No ${selector}`)
    element.dispatchEvent(new window.Event('click', { bubbles: true }))
    return settle()
  }
  await click(`[data-conv="${CHAT}"]`)
  return {
    server,
    shown: () => document.getElementById('accessPillText')?.textContent,
    /** The page's own timers go off once. */
    tick: () => {
      for (const run of ticks) run()
      return settle()
    },
    pick: async (mode: string) => {
      await click('#accessPill')
      await click(`[data-access="${mode}"]`)
    },
    send: async (text: string) => {
      const input = document.getElementById('input') as HTMLTextAreaElement
      input.value = text
      document
        .getElementById('composer')
        ?.dispatchEvent(new window.Event('submit', { cancelable: true }))
      await settle()
    },
  }
}

describe('the access mode on the phone', () => {
  it('follows a pick on the computer while the chat is open', async () => {
    const phone = await openPhone('full', 'full')
    expect(phone.shown()).toBe('Full access')
    phone.server.mode = 'manual'
    await phone.tick()
    expect(phone.shown()).toBe('Manual')
    await phone.send('go on')
    expect(phone.server.sent.map((turn) => turn.accessMode)).toEqual(['manual'])
  })

  it('shows the chat’s own mode when it is opened, not an older choice', async () => {
    expect((await openPhone('full', 'manual')).shown()).toBe('Manual')
    expect((await openPhone('manual', 'auto')).shown()).toBe('Auto')
    // Never saved with one: what this phone chose for it.
    expect((await openPhone('manual', null)).shown()).toBe('Manual')
  })

  it('hands a pick to the server at once', async () => {
    const phone = await openPhone('full', 'full')
    await phone.pick('manual')
    expect(phone.server.mode).toBe('manual')
    expect(phone.shown()).toBe('Manual')
    expect(phone.server.sent).toEqual([])
  })

  it('does not show a pick the server did not take', async () => {
    const phone = await openPhone('full', 'manual')
    phone.server.refuse = true
    await phone.pick('full')
    expect(phone.shown()).toBe('Manual')
  })
})
