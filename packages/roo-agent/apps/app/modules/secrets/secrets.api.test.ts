import { afterEach, expect, it, mock } from 'bun:test'

mock.module('@/modules/browser/agent-server-url.helpers', () => ({
  resolveAgentServerUrl: async () => 'http://127.0.0.1:1',
}))
const { setTotpEnabled } = await import('./secrets.api')

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

const refuse = (body: BodyInit) => {
  globalThis.fetch = (async () =>
    new Response(body, { status: 500 })) as unknown as typeof fetch
  return setTotpEnabled(true)
}

it('passes on what the server says about a failure', async () => {
  const text = 'Another open Roo is saving here. Nothing was changed.'
  await expect(refuse(JSON.stringify({ error: text }))).rejects.toThrow(text)
  // An unexpected failure comes as an object, from the app-wide handler.
  const unexpected = JSON.stringify({ error: { message: text, code: 'x' } })
  await expect(refuse(unexpected)).rejects.toThrow(text)
  for (const body of ['', '{}', 'null', '{"error":{}}']) {
    await expect(refuse(body)).rejects.toThrow('Request failed (500)')
  }
})
