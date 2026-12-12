import { describe, expect, it, mock } from 'bun:test'
import { connectMcpClient } from '../../src/agent/mcp-builder'

describe('connectMcpClient connect timeout', () => {
  it('closes a client that connects after its connect timed out', async () => {
    let resolveConnect: ((client: unknown) => void) | undefined
    const lateClose = mock(async () => undefined)
    const create = (() =>
      new Promise((resolve) => {
        resolveConnect = resolve
      })) as unknown as NonNullable<
      Parameters<typeof connectMcpClient>[1]
    >['create']

    const result = await connectMcpClient(
      { name: 'slow', url: 'http://127.0.0.1:1/mcp', transport: 'http' },
      { create, timeoutMs: 20 },
    )
    expect(result).toBeNull()

    // The slow server finishes connecting after Roo gave up on it.
    resolveConnect?.({ close: lateClose, tools: async () => ({}) })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(lateClose).toHaveBeenCalledTimes(1)
  })
})
