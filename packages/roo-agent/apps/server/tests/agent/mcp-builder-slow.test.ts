import { afterEach, describe, expect, it } from 'bun:test'
import {
  buildMcpServerSpecs,
  createMcpClients,
} from '../../src/agent/mcp-builder'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

describe('a custom app that never answers', () => {
  it('shares one budget across probe and connect and is skipped in the next chat', async () => {
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => new Promise<Response>(() => {}),
    })
    cleanups.push(() => server.stop(true))
    const url = `http://127.0.0.1:${server.port}/mcp`
    const deps = {
      browserContext: {
        customMcpServers: [{ name: 'hang', url }],
      } as never,
      probeTimeoutMs: 30,
      connectBudgetMs: 100,
    }

    const started = performance.now()
    const specs = await buildMcpServerSpecs(deps)
    expect(specs[0]?.connectTimeoutMs).toBeLessThanOrEqual(100)
    expect(performance.now() - started).toBeLessThan(200)
    const bundle = await createMcpClients(specs)
    expect(bundle.clients).toHaveLength(0)
    expect(bundle.unavailable).toEqual([url])
    expect(performance.now() - started).toBeLessThan(250)

    const againStarted = performance.now()
    const againSpecs = await buildMcpServerSpecs(deps)
    expect(performance.now() - againStarted).toBeLessThan(30)
    const again = await createMcpClients(againSpecs)
    expect(again.clients).toHaveLength(0)
    expect(again.unavailable).toEqual([url])
    expect(performance.now() - againStarted).toBeLessThan(50)
  })
})
