import { describe, expect, it } from 'bun:test'
import { APP_KEY_HEADER, APP_KEY_REQUIRED } from '@roo/shared/constants/app-key'
import { withAppKey } from './appKey'

const BASE = 'http://127.0.0.1:9105'

/** A stand-in for Roo's server: GETs need its current key. */
function fakeServer(options: { hasKeyRoute?: boolean } = {}) {
  const calls: string[] = []
  const state = { key: 'key-1' }
  const send = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input)
    const sent = new Headers(init?.headers).get(APP_KEY_HEADER)
    calls.push(`${init?.method ?? 'GET'} ${url} ${sent ?? '-'}`)
    if (url === `${BASE}/app-key`) {
      return options.hasKeyRoute === false
        ? new Response(null, { status: 404 })
        : Response.json({ key: state.key })
    }
    if ((init?.method ?? 'GET') === 'GET' && sent !== state.key) {
      return Response.json({ code: APP_KEY_REQUIRED }, { status: 403 })
    }
    return Response.json({ ok: true })
  }) as typeof fetch
  return { calls, state, fetch: withAppKey(send, async () => BASE) }
}

describe('withAppKey', () => {
  it('fetches the key once and sends it on every read', async () => {
    const server = fakeServer()
    const replies = await Promise.all([
      server.fetch(`${BASE}/files`),
      server.fetch(new URL(`${BASE}/agents`)),
      server.fetch(new Request(`${BASE}/providers`)),
    ])
    expect(replies.map((reply) => reply.status)).toEqual([200, 200, 200])
    expect(server.calls).toEqual([
      `POST ${BASE}/app-key -`,
      `GET ${BASE}/files key-1`,
      `GET ${BASE}/agents key-1`,
      `GET ${BASE}/providers key-1`,
    ])
  })

  it('gets the new key after the server restarted', async () => {
    const server = fakeServer()
    await server.fetch(`${BASE}/files`)
    server.state.key = 'key-2'
    expect((await server.fetch(`${BASE}/files`)).status).toBe(200)
    expect((await server.fetch(`${BASE}/files`)).status).toBe(200)
    expect(
      server.calls.filter((call) => call.includes('/app-key')),
    ).toHaveLength(2)
  })

  it('never sends the key anywhere else, and leaves writes alone', async () => {
    const server = fakeServer()
    await server.fetch(`${BASE}/files`)
    server.calls.length = 0
    await server.fetch('http://127.0.0.1:11434/api/tags')
    await server.fetch('http://127.0.0.1:91050/files')
    await server.fetch('https://example.test/')
    await server.fetch(`${BASE}/files/reveal`, { method: 'POST' })
    expect(server.calls.every((call) => call.endsWith(' -'))).toBe(true)
  })

  it('does not follow a redirect with the key', async () => {
    const reached: (string | null)[] = []
    const elsewhere = Bun.serve({
      port: 0,
      fetch: (request) => {
        reached.push(request.headers.get(APP_KEY_HEADER))
        return new Response('sign in')
      },
    })
    const roo = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (request) =>
        request.url.endsWith('/app-key')
          ? Response.json({ key: 'key-1' })
          : Response.redirect(`http://127.0.0.1:${elsewhere.port}/`),
    })
    try {
      const base = `http://127.0.0.1:${roo.port}`
      const read = withAppKey(fetch, async () => base)
      await expect(read(`${base}/start`)).rejects.toThrow()
      expect(reached).toEqual([])
    } finally {
      roo.stop(true)
      elsewhere.stop(true)
    }
  })

  it('still reads when the server hands out no key', async () => {
    const server = fakeServer({ hasKeyRoute: false })
    const reply = await server.fetch(`${BASE}/files`)
    expect(reply.status).toBe(403)
  })
})
