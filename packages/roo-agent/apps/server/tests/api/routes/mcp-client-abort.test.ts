/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * A legacy (2025-era) MCP client that abandons a tool call must stop the
 * tool on Roo's side.
 *
 * ACP CLIs and the native agent's own MCP client drop the HTTP request when a
 * call is cancelled ("steer now", ACP session/cancel) or hits the client's
 * per-call limit. Before this fix the hand-wired legacy leg never noticed, so
 * the tool kept running (a wait, a crawl, an ask_user question) for nobody,
 * still holding its tab. This runs a real Bun server and a real fetch.
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { McpServer } from '@modelcontextprotocol/server'
import { createMcpRoutes } from '../../../src/api/routes/mcp'

const servers: Array<{ stop(force?: boolean): void }> = []

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true)
})

function slowToolServer(events: string[]) {
  const server = new McpServer({ name: 'test', version: '1.0.0' })
  server.registerTool(
    'slow',
    { description: 'Waits until cancelled.' },
    async (extra: { mcpReq?: { signal?: AbortSignal } }) => {
      events.push('started')
      await new Promise<void>((resolve) => {
        const signal = extra.mcpReq?.signal
        if (!signal) return
        signal.addEventListener(
          'abort',
          () => {
            events.push('aborted')
            resolve()
          },
          { once: true },
        )
      })
      return { content: [{ type: 'text', text: 'done' }] }
    },
  )
  return server
}

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (check()) return true
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return check()
}

describe('/mcp legacy leg and an abandoned call', () => {
  it('aborts the running tool when the client drops the request', async () => {
    const events: string[] = []
    const app = createMcpRoutes({
      browserMcp: {
        validateLeaseToken: () => {},
        createMcpServer: () => slowToolServer(events),
      } as never,
    })
    const server = Bun.serve({ port: 0, fetch: app.fetch })
    servers.push(server)

    const client = new AbortController()
    const call = fetch(`http://127.0.0.1:${server.port}/`, {
      method: 'POST',
      signal: client.signal,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'slow', arguments: {} },
      }),
    }).catch(() => undefined)

    expect(await waitFor(() => events.includes('started'), 3_000)).toBe(true)
    client.abort()
    await call
    expect(await waitFor(() => events.includes('aborted'), 3_000)).toBe(true)
  })
})
