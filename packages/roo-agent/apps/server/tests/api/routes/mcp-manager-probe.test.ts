import { describe, expect, it } from 'bun:test'
import { createMcpManagerRoutes } from '../../../src/api/routes/mcp-manager'

describe('POST /mcp-manager/probe', () => {
  it('reports whether a custom app URL answers', async () => {
    const checked: string[] = []
    const routes = createMcpManagerRoutes({
      getMcpUrl: () => 'http://127.0.0.1:9100/mcp',
      probeUrl: async (url) => {
        checked.push(url)
        return url === 'https://good.test/mcp'
      },
    })

    const good = await routes.request('/probe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://good.test/mcp' }),
    })
    expect(good.status).toBe(200)
    expect(await good.json()).toEqual({ ok: true })

    const bad = await routes.request('/probe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://bad.test/mcp' }),
    })
    expect(await bad.json()).toEqual({ ok: false })
    expect(checked).toEqual(['https://good.test/mcp', 'https://bad.test/mcp'])
  })

  it('rejects a missing or invalid URL', async () => {
    const routes = createMcpManagerRoutes({
      getMcpUrl: () => 'http://127.0.0.1:9100/mcp',
      probeUrl: async () => true,
    })
    const response = await routes.request('/probe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'not a url' }),
    })
    expect(response.status).toBe(400)
  })
})
