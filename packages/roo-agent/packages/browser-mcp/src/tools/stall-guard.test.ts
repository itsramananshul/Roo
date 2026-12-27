import { afterAll, afterEach, describe, expect, it } from 'bun:test'
import {
  decodeText,
  FetchStalledError,
  fetchStallTiming,
  guardedFetch,
  readBody,
  readText,
  stallWatch,
} from './stall-guard'

/** A server that goes silent: no headers, or a body that stops mid-way. */
const server = Bun.serve({
  port: 0,
  idleTimeout: 30,
  async fetch(request) {
    const path = new URL(request.url).pathname
    if (path === '/no-headers') {
      await Bun.sleep(20_000)
      return new Response('late')
    }
    if (path === '/stops') {
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('first bytes'))
          },
        }),
      )
    }
    if (path === '/trickle') {
      let sent = 0
      return new Response(
        new ReadableStream({
          async pull(controller) {
            await Bun.sleep(60)
            if (sent++ >= 6) controller.close()
            else controller.enqueue(new TextEncoder().encode('x'))
          },
        }),
      )
    }
    return new Response('ok')
  },
})
const base = `http://127.0.0.1:${server.port}`

describe('server-side fetches that go silent', () => {
  const idleMs = fetchStallTiming.idleMs
  afterEach(() => {
    fetchStallTiming.idleMs = idleMs
  })
  afterAll(() => server.stop(true))

  const settle = <T>(promise: Promise<T>) =>
    Promise.race([
      promise.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      ),
      Bun.sleep(3_000).then(() => 'still waiting' as const),
    ])

  it('fails when the headers never come', async () => {
    fetchStallTiming.idleMs = 150
    const outcome = await settle(guardedFetch(`${base}/no-headers`))
    expect(outcome).toMatchObject({ error: expect.any(FetchStalledError) })
  })

  it('fails when the body stops arriving', async () => {
    fetchStallTiming.idleMs = 150
    const outcome = await settle(
      guardedFetch(`${base}/stops`).then(({ response, watch }) =>
        readBody(response, watch).finally(watch.dispose),
      ),
    )
    expect(outcome).toMatchObject({ error: expect.any(FetchStalledError) })
  })

  it('never cuts off a slow body that keeps arriving', async () => {
    fetchStallTiming.idleMs = 150
    const outcome = await settle(
      guardedFetch(`${base}/trickle`).then(({ response, watch }) =>
        readText(response, watch).finally(watch.dispose),
      ),
    )
    expect(outcome).toEqual({ value: 'xxxxxx' })
  })

  it('decodes a body in the charset its content type names', async () => {
    const response = new Response(
      new Uint8Array([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]),
      {
        headers: {
          'content-type': 'application/rss+xml; charset=windows-1251',
        },
      },
    )
    const watch = stallWatch('https://x.test/feed')
    try {
      expect(await readText(response, watch)).toBe('Привет')
    } finally {
      watch.dispose()
    }
  })

  it('reads the encoding from an XML declaration', () => {
    const head = new TextEncoder().encode(
      '<?xml version="1.0" encoding="windows-1251"?><rss>',
    )
    const body = new Uint8Array([...head, 0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2])
    expect(decodeText(body, 'application/rss+xml')).toContain('Привет')
  })

  it('reports Stop as the abort, not as a stall', async () => {
    const controller = new AbortController()
    const call = settle(
      guardedFetch(`${base}/no-headers`, {}, controller.signal),
    )
    setTimeout(() => controller.abort(), 50)
    const outcome = await call
    expect(outcome).toHaveProperty('error')
    expect((outcome as { error: unknown }).error).not.toBeInstanceOf(
      FetchStalledError,
    )
  })
})

describe('readText encodings', () => {
  const decode = async (response: Response) => {
    const watch = stallWatch('http://127.0.0.1/feed')
    try {
      return await readText(response, watch)
    } finally {
      watch.dispose()
    }
  }

  it('uses the charset from the content-type header', async () => {
    const response = new Response(
      new Uint8Array(Buffer.from('Café Zürich', 'latin1')),
      {
        headers: {
          'content-type': 'application/rss+xml; charset=ISO-8859-1',
        },
      },
    )
    expect(await decode(response)).toBe('Café Zürich')
  })

  it('uses the encoding declared in an XML declaration', async () => {
    const response = new Response(
      new Uint8Array(
        Buffer.from(
          '<?xml version="1.0" encoding="ISO-8859-1"?><rss><title>Café Zürich</title></rss>',
          'latin1',
        ),
      ),
      { headers: { 'content-type': 'application/rss+xml' } },
    )
    expect(await decode(response)).toBe(
      '<?xml version="1.0" encoding="ISO-8859-1"?><rss><title>Café Zürich</title></rss>',
    )
  })
})
