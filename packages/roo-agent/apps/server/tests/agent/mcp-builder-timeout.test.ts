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

  it('skips an app whose tool list times out without waiting for its close', async () => {
    const close = mock(() => new Promise<void>(() => {}))
    const create = (() =>
      Promise.resolve({
        close,
        tools: () => new Promise<Record<string, unknown>>(() => {}),
      })) as unknown as NonNullable<
      Parameters<typeof connectMcpClient>[1]
    >['create']
    const started = performance.now()
    const result = await Promise.race([
      connectMcpClient(
        { name: 'slow', url: 'http://127.0.0.1:1/mcp', transport: 'http' },
        { create, timeoutMs: 20 },
      ),
      new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 300)),
    ])
    expect(result).toBeNull()
    expect(performance.now() - started).toBeLessThan(300)
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('uses one deadline for connect and listing tools', async () => {
    const create = (() =>
      new Promise((resolve) =>
        setTimeout(
          () =>
            resolve({
              close: async () => undefined,
              tools: () => new Promise<Record<string, unknown>>(() => {}),
            }),
          60,
        ),
      )) as unknown as NonNullable<
      Parameters<typeof connectMcpClient>[1]
    >['create']
    const started = performance.now()
    const result = await connectMcpClient(
      { name: 'slow', url: 'http://127.0.0.1:1/mcp', transport: 'http' },
      { create, timeoutMs: 100 },
    )
    expect(result).toBeNull()
    // A fresh 100ms timer for tools() would take about 160ms.
    expect(performance.now() - started).toBeLessThan(140)
  })
})
