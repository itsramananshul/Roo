import { describe, expect, it } from 'bun:test'
import { stopAgentRun } from './stop-agent-run'

function recorder(status = 200) {
  const requests: string[] = []
  const told: string[] = []
  return {
    requests,
    told,
    deps: {
      tellViews: async (signal: { conversationId: string }) => {
        told.push(signal.conversationId)
      },
      resolveServerUrl: async () => 'http://127.0.0.1:9000',
      fetch: (async (input: string, init?: RequestInit) => {
        requests.push(`${init?.method} ${input}`)
        return new Response(null, { status })
      }) as unknown as typeof fetch,
    },
  }
}

describe("a page's Stop button", () => {
  it('stops the run on the server when no view shows the chat', async () => {
    const { deps, requests, told } = recorder()
    await stopAgentRun('chat-1', deps)
    expect(requests).toEqual(['POST http://127.0.0.1:9000/chat/chat-1/stop'])
    expect(told).toEqual(['chat-1'])
  })

  it('still asks the server when the views cannot be told', async () => {
    const { deps, requests } = recorder()
    await stopAgentRun('chat-1', {
      ...deps,
      tellViews: async () => {
        throw new Error('storage is full')
      },
    })
    expect(requests).toHaveLength(1)
  })
})
