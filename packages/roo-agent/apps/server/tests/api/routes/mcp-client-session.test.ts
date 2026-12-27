import { afterEach, describe, expect, it } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createMultiAgentBrowser } from '@roo/browser-mcp/tools/multi-agent-browser.test-support'
import { createMcpRoutes } from '../../../src/api/routes/mcp'
import { BrowserMcpModule } from '../../../src/api/services/mcp/browser-mcp-module'

const servers: Array<{ stop(force?: boolean): void }> = []
const clients: Array<{ close(): Promise<void> }> = []

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => {})
  for (const server of servers.splice(0)) server.stop(true)
})

const textOf = (result: { content: unknown }) =>
  Array.isArray(result.content)
    ? result.content
        .map((item: { text?: string }) => item.text ?? '')
        .join('\n')
    : ''

describe('parallel first calls of one MCP client', () => {
  it('share one session handle and can use every tab they opened', async () => {
    const browser = createMultiAgentBrowser()
    const app = createMcpRoutes({
      browserMcp: new BrowserMcpModule({
        version: 'test',
        browserSession: browser.session,
        conversationRuns: { activeRun: () => undefined } as never,
      }),
    })
    const server = Bun.serve({ port: 0, fetch: app.fetch })
    servers.push(server)
    const client = new Client({ name: 'parallel', version: '1.0.0' })
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${server.port}/`),
      ),
    )
    clients.push(client)

    const [first, second] = await Promise.all([
      client.callTool({
        name: 'tabs',
        arguments: { action: 'new', url: 'https://a.example' },
      }),
      client.callTool({
        name: 'tabs',
        arguments: { action: 'new', url: 'https://b.example' },
      }),
    ])
    const handleFirst = (first as { _meta?: Record<string, unknown> })._meta?.[
      'roo/session'
    ]
    const handleSecond = (second as { _meta?: Record<string, unknown> })
      ._meta?.['roo/session']
    expect(typeof handleFirst).toBe('string')
    expect(handleSecond).toBe(handleFirst)

    const session = handleSecond as string
    const listed = await client.callTool({
      name: 'tabs',
      arguments: { action: 'list', session },
    })
    expect(textOf(listed as { content: unknown })).toContain(
      'https://a.example) [owner: yours]',
    )
    expect(textOf(listed as { content: unknown })).toContain(
      'https://b.example) [owner: yours]',
    )
    const page = Number(
      textOf(first as { content: unknown }).match(/page (\d+)/)?.[1],
    )
    const closed = await client.callTool({
      name: 'tabs',
      arguments: { action: 'close', page, session },
    })
    expect((closed as { isError?: boolean }).isError).toBeFalsy()
  })
})
