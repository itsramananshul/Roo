import { expect, it } from 'bun:test'
import { parseHTML } from 'linkedom'
import { REMOTE_MOBILE_PAGE } from '../../../src/api/remote/mobile-page'

const settle = () => new Promise((resolve) => setTimeout(resolve, 10))

it('does not run two screen view loops when the mode changes quickly', async () => {
  const { window, document } = parseHTML(REMOTE_MOBILE_PAGE)
  const screenFetches: Array<{
    mode: string
    resolve: (response: Response) => void
  }> = []
  const timers = new Map<number, () => void>()
  let nextTimer = 1
  const fetch = (url: string): Promise<Response> => {
    if (url.startsWith('/remote/screen/')) {
      return new Promise((resolve) => {
        screenFetches.push({
          mode: url.slice('/remote/screen/'.length),
          resolve,
        })
      })
    }
    const path = url.replace('/remote/api', '')
    if (path === '/conversations')
      return Promise.resolve(Response.json({ conversations: [] }))
    if (path === '/agents')
      return Promise.resolve(Response.json({ agents: [] }))
    if (path === '/providers')
      return Promise.resolve(Response.json({ providers: [] }))
    if (path === '/chat/runs')
      return Promise.resolve(Response.json({ conversationIds: [] }))
    if (path === '/ask-user/pending')
      return Promise.resolve(Response.json({ requests: [] }))
    return Promise.resolve(Response.json({}))
  }
  const stored = new Map([['bos.remote.token', 'fake-token']])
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
    confirm: () => true,
    getComputedStyle: () => ({}),
    requestAnimationFrame: (run: () => void) => {
      const id = nextTimer++
      timers.set(id, run)
      return id
    },
    setTimeout: (run: () => void) => {
      const id = nextTimer++
      timers.set(id, run)
      return id
    },
    clearTimeout: (id: number) => {
      timers.delete(id)
    },
    setInterval: () => 0,
    URL: {
      createObjectURL: () => 'blob:frame',
      revokeObjectURL: () => {},
    },
  }
  Object.assign(window, { matchMedia: () => ({ matches: false }) })
  const scripts = [...document.querySelectorAll('script')]
    .map((script) => script.textContent)
    .join('\n;')
  new Function(...Object.keys(globals), scripts)(...Object.values(globals))
  await settle()

  const click = (selector: string) => {
    document
      .querySelector(selector)
      ?.dispatchEvent(new window.Event('click', { bubbles: true }))
  }
  click('#screenBtn')
  await settle()
  expect(screenFetches.map((each) => each.mode)).toEqual(['tab'])

  click('[data-mode="desktop"]')
  click('[data-mode="tab"]')
  await settle()
  expect(screenFetches.map((each) => each.mode)).toEqual([
    'tab',
    'desktop',
    'tab',
  ])

  // The first request answers after the mode is back on tab; it must not
  // schedule another loop beside the current one.
  screenFetches[0]?.resolve(new Response(new Uint8Array([1]), { status: 200 }))
  await settle()
  for (const run of [...timers.values()]) run()
  await settle()
  expect(screenFetches).toHaveLength(3)
})
