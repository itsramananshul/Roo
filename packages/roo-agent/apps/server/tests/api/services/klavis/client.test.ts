import { describe, expect, it, mock } from 'bun:test'

mock.module('@roo/shared/constants/timeouts', () => ({
  TIMEOUTS: { KLAVIS_FETCH: 80 },
}))

const { KlavisClient } = await import(
  '../../../../src/api/services/klavis/client'
)

describe('KlavisClient', () => {
  it('stops waiting when the response body never finishes', async () => {
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"integrations":'))
          init?.signal?.addEventListener('abort', () => {
            const error = new Error('aborted')
            error.name = 'AbortError'
            controller.error(error)
          })
        },
      })
      return new Response(stream, {
        headers: { 'Content-Type': 'application/json' },
      })
    }) as unknown as typeof fetch
    try {
      const client = new KlavisClient({ baseUrl: 'http://klavis.test' })
      const outcome = client.getUserIntegrations('roo-1').then(
        () => 'answered',
        (error: unknown) =>
          error instanceof Error ? error.message : String(error),
      )
      expect(
        await Promise.race([
          outcome,
          Bun.sleep(1_000).then(() => 'still waiting'),
        ]),
      ).toBe('Klavis request timed out after 80ms')
    } finally {
      globalThis.fetch = realFetch
    }
  })
})
