import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'

mock.module('@/lib/browser/helpers', () => ({
  getAgentServerUrl: async () => 'http://127.0.0.1:9105',
}))
mock.module('@/lib/log-error', () => ({ logError: () => {} }))
mock.module('@/lib/mcp/mcpServerStorage', () => ({
  mcpServerStorage: { getValue: async () => [] },
}))
mock.module('../personalization/personalizationStorage', () => ({
  personalizationStorage: { getValue: async () => '' },
}))

const { getChatServerResponse } = await import('./getChatServerResponse')
const originalFetch = globalThis.fetch

/**
 * The server's side of a run: a chat response is only a view of it, and
 * nothing but POST /chat/:id/stop ends it.
 */
class FakeServer {
  readonly stops: string[] = []
  /** Stop requests that arrive before the run exists. */
  startsAfterStops = 0
  reachable = true
  running: string | undefined
  private endStream = () => {}

  fetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(input)).pathname
    if (path === '/chat') {
      const { conversationId } = JSON.parse(String(init?.body))
      if (this.startsAfterStops === 0) this.running = conversationId
      return new Response(this.stream(init?.signal ?? undefined))
    }
    if (!this.reachable) throw new TypeError('Failed to fetch')
    this.stops.push(path)
    if (this.stops.length === this.startsAfterStops) {
      this.running = path.split('/')[2]
      return Response.json({ stopped: false })
    }
    const stopped = path === `/chat/${this.running}/stop`
    if (stopped) {
      this.running = undefined
      this.endStream()
    }
    return Response.json({ stopped })
  }

  private stream(signal: AbortSignal | undefined): ReadableStream<Uint8Array> {
    return new ReadableStream({
      start: (controller) => {
        this.endStream = () => controller.close()
        const drop = () => {
          try {
            controller.error(signal?.reason)
          } catch {}
        }
        if (signal?.aborted) drop()
        else signal?.addEventListener('abort', drop)
      },
    })
  }
}

let server: FakeServer

beforeEach(() => {
  server = new FakeServer()
  globalThis.fetch = server.fetch as typeof fetch
})
afterEach(() => {
  globalThis.fetch = originalFetch
})

async function cancelledRun(): Promise<unknown> {
  const cancel = new AbortController()
  const run = getChatServerResponse({
    message: 'send the report',
    signal: cancel.signal,
  }).catch((error: unknown) => error)
  await Bun.sleep(20)
  cancel.abort()
  return await run
}

describe('cancelling a scheduled run', () => {
  it('stops the run on the server', async () => {
    expect(await cancelledRun()).toBeInstanceOf(Error)
    expect(server.stops).toHaveLength(1)
    expect(server.running).toBeUndefined()
  })

  it('stops a run that the server only starts after the first stop', async () => {
    server.startsAfterStops = 1
    expect(await cancelledRun()).toBeInstanceOf(Error)
    expect(server.stops).toHaveLength(2)
    expect(server.running).toBeUndefined()
  })

  it('still ends when the server cannot be reached', async () => {
    server.reachable = false
    expect(await cancelledRun()).toBeInstanceOf(Error)
  })

  it('does not start a run that was cancelled before', async () => {
    await expect(
      getChatServerResponse({ message: 'x', signal: AbortSignal.abort() }),
    ).rejects.toBeInstanceOf(Error)
    expect(server.running).toBeUndefined()
  })
})
