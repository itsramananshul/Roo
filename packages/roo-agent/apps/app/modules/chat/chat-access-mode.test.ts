import { afterEach, describe, expect, it, mock } from 'bun:test'

mock.module('@wxt-dev/storage', () => ({
  storage: { defineItem: () => ({}) },
}))
const { fetchAccessMode } = await import('./chat-access-mode')

const realFetch = globalThis.fetch

function answer(body: unknown, status = 200) {
  globalThis.fetch = (async () =>
    Response.json(body, { status })) as unknown as typeof fetch
}

const ask = () => fetchAccessMode('http://127.0.0.1:1', 'a chat')

describe('the access mode the server names', () => {
  afterEach(() => {
    globalThis.fetch = realFetch
  })

  it('tells a chat the server does not know from one without a mode', async () => {
    answer({ accessMode: 'manual' })
    expect(await ask()).toBe('manual')
    answer({ accessMode: null })
    expect(await ask()).toBeNull()
    answer({ accessMode: null, known: false })
    expect(await ask()).toBeUndefined()
  })

  it('fails when the server fails', async () => {
    for (const status of [403, 500, 503]) {
      answer({ error: 'no' }, status)
      await expect(ask()).rejects.toThrow(String(status))
    }
  })
})
