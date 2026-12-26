import { afterEach, describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { listen } from '../../src/api/listen'
import { requireLoopbackPeer } from '../../src/api/middleware/require-loopback-peer'
import { createTranscribeRoutes } from '../../src/api/routes/transcribe'
import type { Env } from '../../src/api/types'

const MB = 1024 * 1024
/** 75 minutes of silence as the panel sends it: 16 kHz, 16 bit, mono. */
const LONG_DICTATION_BYTES = 75 * 60 * 16_000 * 2

const servers: Array<{ stop(force?: boolean): unknown }> = []

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true)
})

function start(longDictation: boolean) {
  const app = new Hono<Env>()
  app.use('/*', requireLoopbackPeer())
  app.route(
    '/transcribe',
    createTranscribeRoutes({
      providerStore: { list: async () => [] } as never,
      local: {
        transcribe: async (input: { audio: Uint8Array }) => ({
          text: `${input.audio.byteLength} bytes`,
          engine: 'fake',
          locale: null,
        }),
      } as never,
    }),
  )
  app.post('/other', async (c) => {
    let bytes = 0
    for await (const chunk of c.req.raw.body ?? []) bytes += chunk.byteLength
    return c.text(`${bytes}`)
  })
  const server = listen(app, { port: 0, hostname: '127.0.0.1', longDictation })
  servers.push(server)
  return `http://127.0.0.1:${server.port}`
}

function dictation(): FormData {
  const form = new FormData()
  form.append('engine', 'local')
  form.append(
    'audio',
    new File([new Uint8Array(LONG_DICTATION_BYTES)], 'speech.wav', {
      type: 'audio/wav',
    }),
  )
  return form
}

/** A body that does not say how large it is. */
function chunks(count: number): ReadableStream<Uint8Array> {
  const chunk = new Uint8Array(MB)
  let sent = 0
  return new ReadableStream({
    pull(controller) {
      if (sent++ < count) controller.enqueue(chunk)
      else controller.close()
    },
  })
}

/** Bun may cut the connection of an upload it refuses before the answer. */
const post = (url: string, body: BodyInit) =>
  fetch(url, { method: 'POST', body }).then(
    (response) => response.status,
    () => 'refused' as const,
  )

describe('listen', () => {
  it('takes a dictation of more than 70 minutes', async () => {
    const response = await fetch(`${start(true)}/transcribe`, {
      method: 'POST',
      body: dictation(),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      text: `${LONG_DICTATION_BYTES} bytes`,
    })
  })

  it('keeps the usual limit for every other request', async () => {
    const url = start(true)
    expect(await post(`${url}/other`, new Uint8Array(129 * MB))).not.toBe(200)
    expect(await post(`${url}/other`, chunks(129))).not.toBe(200)
    expect(
      await post(`${url}/transcribe/local/prepare`, new Uint8Array(129 * MB)),
    ).not.toBe(200)
  })

  it('still answers a request sent in chunks', async () => {
    const response = await fetch(`${start(true)}/other`, {
      method: 'POST',
      body: chunks(3),
    })
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(`${3 * MB}`)
  })

  it('keeps the usual limit on the listeners for the phone', async () => {
    expect(await post(`${start(false)}/transcribe`, dictation())).not.toBe(200)
  })
})
