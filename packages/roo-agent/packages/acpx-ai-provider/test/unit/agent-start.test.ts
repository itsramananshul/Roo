import { describe, expect, test } from 'bun:test'
import type { AcpRuntime } from 'acpx/runtime'
import { type AcpxAgentStart, createAcpxProvider } from '../../src/index'
import { MockAcpRuntime } from '../helpers/mock-acp-runtime'

/** The inner parts of acpx that start an agent and send it a prompt. */
class Client {
  live = false
  started: unknown[] = []
  prompts: unknown[] = []
  options = { agentProcessEnv: { KEY: 'mine' } as Record<string, string> }
  initializeResult = { agentInfo: { name: 'OpenCode' } }
  hasLiveConnection = () => this.live
  start = async () => {
    if (this.live) return
    this.live = true
    this.started.push(this.options.agentProcessEnv)
  }
  prompt = async (...args: unknown[]) => {
    this.prompts.push(args[1])
    return 'answer'
  }
}

async function clientWith(
  onAgentStart: () => Promise<AcpxAgentStart>,
  client: object = new Client(),
) {
  const manager = { createClient: (_options: unknown) => client }
  const runtime = Object.assign(new MockAcpRuntime(), {
    getManager: async () => manager,
  }) as unknown as AcpRuntime
  await createAcpxProvider({ agent: 'any', runtime, onAgentStart }).prepare()
  return manager.createClient({}) as Client
}

const ask = (client: Client, text: string, signal?: AbortSignal) =>
  client.prompt('session', text, null, null, null, { signal })

describe('AcpxProviderSettings.onAgentStart', () => {
  test('sends a prompt only once this start of the agent is ready', async () => {
    let starts = 0
    const names: unknown[] = []
    const client = await clientWith(async () => {
      const start = ++starts
      return {
        env: { START: String(start) },
        ready: async (name) => {
          names.push(name)
          if (start === 2) throw new Error('not ready')
        },
      }
    })
    await client.start()
    await client.start()
    expect(await ask(client, 'one')).toBe('answer')
    client.live = false
    await client.start()
    await expect(ask(client, 'two')).rejects.toThrow('not ready')
    client.live = false
    await client.start()
    await ask(client, 'three')
    expect(client.started).toEqual(
      ['1', '2', '3'].map((START) => ({ KEY: 'mine', START })),
    )
    expect(client.prompts).toEqual(['one', 'three'])
    expect(names).toEqual(['OpenCode', 'OpenCode', 'OpenCode'])
  })

  test.each([false, true])('sends nothing after a stop', async (fails) => {
    const stop = new AbortController()
    const client = await clientWith(async () => ({
      env: {},
      ready: async () => {
        stop.abort(new Error('stopped'))
        if (fails) throw new Error('waited for nothing')
      },
    }))
    await client.start()
    await expect(ask(client, 'one', stop.signal)).rejects.toThrow('stopped')
    expect(client.prompts).toEqual([])
  })

  test('sends nothing when acpx cannot be checked', async () => {
    const onAgentStart = async () => ({ env: {}, ready: async () => {} })
    const provider = createAcpxProvider({
      agent: 'any',
      runtime: new MockAcpRuntime(),
      onAgentStart,
    })
    await expect(provider.prepare()).rejects.toThrow('cannot check')
    for (const part of ['start', 'prompt', 'options', 'hasLiveConnection']) {
      const client = Object.assign(new Client(), { [part]: undefined })
      await expect(clientWith(onAgentStart, client)).rejects.toThrow(
        'cannot check',
      )
    }
    const unseen = await clientWith(onAgentStart)
    await expect(ask(unseen, 'one')).rejects.toThrow('cannot check')
    expect(unseen.prompts).toEqual([])
  })
})
