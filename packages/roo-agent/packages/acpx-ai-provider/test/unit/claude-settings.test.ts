import { describe, expect, test } from 'bun:test'
import type { AcpRuntime } from 'acpx/runtime'
import { createAcpxProvider } from '../../src/index'
import { MockAcpRuntime } from '../helpers/mock-acp-runtime'

const claudeSettings = { permissions: { ask: ['Bash(npm test)'] } }

/** A runtime with the inner parts of acpx that build a session's `_meta`. */
function runtimeWith(client: Record<string, unknown>) {
  const manager = { createClient: (_options: unknown) => client }
  const runtime = Object.assign(new MockAcpRuntime(), {
    getManager: async () => manager,
  })
  return { runtime: runtime as AcpRuntime, manager }
}

describe('AcpxProviderSettings.claudeSettings', () => {
  test('adds the settings and keeps what acpx sends itself', async () => {
    const own = {
      systemPrompt: { append: 'Be terse.' },
      claudeCode: { options: { model: 'fast', settingSources: ['project'] } },
    }
    const { runtime, manager } = runtimeWith({ sessionMeta: () => own })
    const provider = createAcpxProvider({
      agent: 'claude',
      runtime,
      claudeSettings,
    })
    await provider.prepare()
    await provider.prepare({ sessionKey: 'another' })

    const client = manager.createClient({}) as { sessionMeta(): unknown }
    expect(client.sessionMeta()).toEqual({
      ...own,
      claudeCode: {
        options: { ...own.claudeCode.options, settings: claudeSettings },
      },
    })
  })

  test('tells Claude Code to keep no transcript, with and without settings', async () => {
    for (const settings of [undefined, claudeSettings]) {
      const { runtime, manager } = runtimeWith({ sessionMeta: () => undefined })
      await createAcpxProvider({
        agent: 'claude',
        runtime,
        claudeSettings: settings,
        claudeTranscript: false,
      }).prepare()

      const client = manager.createClient({}) as { sessionMeta(): unknown }
      expect(client.sessionMeta()).toEqual({
        claudeCode: {
          options: { ...(settings && { settings }), persistSession: false },
        },
      })
    }
  })

  test('opens no session when acpx cannot pass them on', async () => {
    const runtime = new MockAcpRuntime()
    const provider = createAcpxProvider({
      agent: 'claude',
      runtime,
      claudeSettings,
    })
    await expect(provider.prepare()).rejects.toThrow('cannot hand settings')
    await expect(provider.prepare()).rejects.toThrow('cannot hand settings')
    expect(runtime.ensureSessionCalls).toEqual([])

    const { runtime: changed, manager } = runtimeWith({})
    await createAcpxProvider({
      agent: 'claude',
      runtime: changed,
      claudeSettings,
    }).prepare()
    expect(() => manager.createClient({})).toThrow('cannot hand settings')
  })
})
