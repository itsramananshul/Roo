/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * A program outside Roo has no run that ends. What it set for its task ends
 * when it closes its session, or when it is gone for as long as its tabs stay
 * its own. The browser is a fake; the calls go through the real route.
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createBrowserOutputFileAccess } from '@roo/browser-mcp/output-file'
import { createMultiAgentBrowser } from '@roo/browser-mcp/tools/multi-agent-browser.test-support'
import { createMcpRoutes } from '../../../../src/api/routes/mcp'
import { BrowserMcpModule } from '../../../../src/api/services/mcp/browser-mcp-module'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const camera = {
  action: 'set',
  origin: 'https://meet.example',
  permission: 'camera',
  setting: 'grant',
}

function start(clientIdleMs?: number) {
  const browser = createMultiAgentBrowser()
  const module = new BrowserMcpModule({
    version: 'test',
    browserSession: browser.session,
    conversationRuns: { activeRun: () => undefined } as never,
    clientIdleMs,
  })
  const app = createMcpRoutes({ browserMcp: module })
  const server = Bun.serve({ port: 0, fetch: app.fetch })
  cleanups.push(() => server.stop(true))
  const connect = async () => {
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${server.port}/`),
    )
    const client = new Client({ name: 'outside', version: '1.0.0' })
    await client.connect(transport)
    cleanups.push(() => client.close().catch(() => {}))
    const set = async (session?: string) => {
      const result = await client.callTool({
        name: 'site_permissions',
        arguments: { ...camera, ...(session && { session }) },
      })
      expect(result.isError).toBeFalsy()
      return result._meta?.['roo/session'] as string
    }
    return { transport, set }
  }
  const done = () => browser.permissionCalls.map(({ op }) => op)
  return { connect, done }
}

describe('site permissions of a program outside Roo', () => {
  it('end when it closes its session', async () => {
    const { connect, done } = start()
    const client = await connect()
    await client.set()
    await client.transport.terminateSession()
    await Bun.sleep(5)
    expect(done()).toEqual(['set', 'reset'])
  })

  it('stay when another program closes its session', async () => {
    const { connect, done } = start()
    const [client, other] = [await connect(), await connect()]
    await client.set()
    await other.set()
    await other.transport.terminateSession()
    await Bun.sleep(5)
    // CDP can only clear all; the first program's is set again.
    expect(done()).toEqual(['set', 'set', 'reset', 'set'])
  })

  it('end when it is gone, not while it works on', async () => {
    const { connect, done } = start(60)
    const client = await connect()
    const session = await client.set()
    for (let i = 0; i < 4; i++) {
      await Bun.sleep(30)
      await client.set(session)
    }
    expect(done()).not.toContain('reset')
    await Bun.sleep(120)
    expect(done().at(-1)).toBe('reset')
  })
})

describe('site permissions of a chat', () => {
  it('end with its run', async () => {
    const browser = createMultiAgentBrowser()
    let endRun: ((conversationId: string, tabIds: number[]) => void) | undefined
    const run = {
      conversationId: 'chat-1',
      runId: 'run-1',
      startedAt: 0,
      signal: new AbortController().signal,
      hasOpenToolCall: () => false,
      associateTabs: () => true,
      markWorkingTabs: () => true,
    }
    const module = new BrowserMcpModule({
      version: 'test',
      browserSession: browser.session,
      conversationRuns: {
        activeRun: () => run as never,
        onRunEnded: (listener) => {
          endRun = listener as typeof endRun
        },
      },
      tabGroups: { addCreatedPages: () => {} },
    })
    const lease = module.createLease({
      conversationId: 'chat-1',
      readOnly: false,
      outputFileAccess: createBrowserOutputFileAccess(),
    })
    const { _registeredTools: tools } = module.createMcpServer({
      leaseToken: lease.token,
    }) as unknown as {
      _registeredTools: Record<
        string,
        { handler: (args: object) => Promise<{ isError?: boolean }> }
      >
    }
    const result = await tools.site_permissions.handler(camera)
    expect(result.isError).toBeFalsy()

    endRun?.('chat-2', [])
    await Bun.sleep(5)
    expect(browser.permissionCalls.map(({ op }) => op)).toEqual(['set'])

    endRun?.('chat-1', [])
    await Bun.sleep(5)
    expect(browser.permissionCalls.map(({ op }) => op)).toEqual([
      'set',
      'reset',
    ])
  })
})
