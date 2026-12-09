import { describe, expect, mock, test } from 'bun:test'
import type { AcpRuntime, AcpRuntimeOptions } from 'acpx/runtime'

const calls: Array<{ kind: string; args: unknown[] }> = []

const createAcpRuntimeMock = mock(
  (_options: AcpRuntimeOptions): AcpRuntime =>
    ({
      ensureSession: async () => ({ sessionKey: 'session' }),
      setConfigOption: async (...args: unknown[]) => {
        calls.push({ kind: 'setConfigOption', args })
        return {}
      },
      getStatus: async () => ({
        models: {
          currentModelId: 'opencode/big-pickle',
          availableModelIds: [
            'opencode/big-pickle',
            'explabs/deepseek-v4.1-flash-uncensored',
          ],
        },
      }),
      cancel: async () => {},
      close: async () => {},
    }) as unknown as AcpRuntime,
)
const createAgentRegistryMock = mock(() => ({
  resolve: () => ['codex'],
  list: () => ['codex'],
}))

mock.module('acpx/runtime', () => ({
  createAcpRuntime: createAcpRuntimeMock,
  createAgentRegistry: createAgentRegistryMock,
  createFileSessionStore: () => ({}),
}))

const { createAcpxProvider } = await import('../../src/provider.ts')

describe('AcpxProvider.setModel', () => {
  test('switches the live session through the agent model config option', async () => {
    calls.length = 0
    const provider = createAcpxProvider({
      agent: 'opencode',
      cwd: '/tmp',
      sessionKey: 'conversation-1',
      sessionMode: 'persistent',
    })

    await provider.prepare()
    await provider.setModel('explabs/deepseek-v4.1-flash-uncensored')

    expect(calls).toHaveLength(1)
    const call = calls[0] as { kind: string; args: unknown[] }
    expect(call.kind).toBe('setConfigOption')
    expect((call.args[0] as { key: string }).key).toBe('model')
    expect((call.args[0] as { value: string }).value).toBe(
      'explabs/deepseek-v4.1-flash-uncensored',
    )
  })

  test('does nothing for an empty model id', async () => {
    calls.length = 0
    const provider = createAcpxProvider({
      agent: 'opencode',
      cwd: '/tmp',
      sessionKey: 'conversation-2',
      sessionMode: 'persistent',
    })

    await provider.prepare()
    await provider.setModel('   ')

    expect(calls).toHaveLength(0)
  })
})
