import { afterEach, describe, expect, it, mock } from 'bun:test'

mock.module('@/lib/browser/helpers', () => ({
  getAgentServerUrl: async () => 'http://127.0.0.1:1',
}))

const { transcribeRecording } = await import('./transcriptionClient')

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

/** What the user reads when the upload fails and /health does `health`. */
async function messageWhen(health: () => Response): Promise<string> {
  globalThis.fetch = (async (url: string) => {
    if (url.endsWith('/health')) return health()
    throw new TypeError('Failed to fetch')
  }) as unknown as typeof fetch
  const error = await transcribeRecording({ audio: new Blob(['x']) }).catch(
    (reason: Error) => reason,
  )
  return (error as Error).message
}

describe('a transcription request that fails', () => {
  it('says the server cannot be reached only when it is not there', async () => {
    const gone = await messageWhen(() => {
      throw new TypeError('Failed to fetch')
    })
    expect(gone).toContain('Couldn’t reach Roo’s local server')
  })

  it('says the connection broke off when the server is running', async () => {
    const running = await messageWhen(() => Response.json({ status: 'ok' }))
    expect(running).toContain('broke off')
    expect(running).not.toContain('Check that Roo is running')
  })
})
