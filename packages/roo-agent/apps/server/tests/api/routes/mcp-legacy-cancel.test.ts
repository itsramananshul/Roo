/**
 * Acceptance tests for legacy (2025-era) MCP cancellation.
 */
import { afterEach, describe, expect, it } from 'bun:test'
import {
  Client as ClientV2,
  StreamableHTTPClientTransport as TransportV2,
} from '@modelcontextprotocol/client'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createMcpRoutes } from '../../../src/api/routes/mcp'
import { BrowserMcpModule } from '../../../src/api/services/mcp/browser-mcp-module'
import { askUserBroker } from '../../../src/lib/ask-user/ask-user-broker'

const servers: Array<{ stop(force?: boolean): void }> = []
const clients: Array<{ close(): Promise<void> }> = []

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => {})
  for (const server of servers.splice(0)) server.stop(true)
  for (const request of askUserBroker.list()) askUserBroker.withdraw(request.id)
})

async function waitFor(check: () => boolean, ms = 2_000): Promise<boolean> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (check()) return true
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return check()
}

function serveMcp(): string {
  const app = createMcpRoutes({
    browserMcp: new BrowserMcpModule({
      version: 'test',
      browserSession: {} as never,
      conversationRuns: { activeRun: () => undefined },
    }),
  })
  const server = Bun.serve({ port: 0, fetch: app.fetch })
  servers.push(server)
  return `http://127.0.0.1:${server.port}/`
}

async function loopbackClientV1() {
  const client = new Client({ name: 'legacy-v1', version: '1.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(serveMcp())))
  clients.push(client)
  return client
}

async function loopbackClientV2() {
  const client = new ClientV2({ name: 'legacy-v2', version: '1.0.0' })
  await client.connect(new TransportV2(new URL(serveMcp())))
  clients.push(client)
  return client
}

const pending = (question: string) =>
  askUserBroker.list().some((request) => request.question === question)

describe('legacy MCP cancellation', () => {
  it('sdk 1.30.1: withdraws ask_user when the call times out', async () => {
    const client = await loopbackClientV1()
    const question = 'Legacy timeout question?'
    const call = client
      .callTool({ name: 'ask_user', arguments: { question } }, undefined, {
        timeout: 400,
      })
      .catch((error: unknown) => error)
    expect(await waitFor(() => pending(question))).toBe(true)
    await call
    expect(await waitFor(() => !pending(question))).toBe(true)
  })

  it('sdk 1.30.1: withdraws ask_user when the caller aborts', async () => {
    const client = await loopbackClientV1()
    const question = 'Legacy abort question?'
    const abort = new AbortController()
    const call = client
      .callTool({ name: 'ask_user', arguments: { question } }, undefined, {
        signal: abort.signal,
      })
      .catch((error: unknown) => error)
    expect(await waitFor(() => pending(question))).toBe(true)
    abort.abort(new Error('stop'))
    await call
    expect(await waitFor(() => !pending(question))).toBe(true)
  })

  it('does not let one client cancel another client’s call with the same request id', async () => {
    const clientA = await loopbackClientV1()
    const clientB = await loopbackClientV1()
    const questionA = 'Client A question?'
    const questionB = 'Client B question?'
    const abortA = new AbortController()
    const callA = clientA
      .callTool(
        { name: 'ask_user', arguments: { question: questionA } },
        undefined,
        { signal: abortA.signal },
      )
      .catch((error: unknown) => error)
    const callB = clientB
      .callTool(
        { name: 'ask_user', arguments: { question: questionB } },
        undefined,
        { timeout: 5_000 },
      )
      .catch((error: unknown) => error)
    expect(await waitFor(() => pending(questionA) && pending(questionB))).toBe(
      true,
    )
    abortA.abort(new Error('stop A'))
    await callA
    expect(await waitFor(() => !pending(questionA))).toBe(true)
    expect(pending(questionB)).toBe(true)
    await clientB.close()
    await callB
    expect(await waitFor(() => !pending(questionB))).toBe(true)
  })

  it('client 2.1.0: withdraws ask_user when the call times out', async () => {
    const client = await loopbackClientV2()
    const question = 'Legacy v2 timeout question?'
    const call = client
      .callTool({ name: 'ask_user', arguments: { question } }, { timeout: 400 })
      .catch((error: unknown) => error)
    expect(await waitFor(() => pending(question))).toBe(true)
    await call
    expect(await waitFor(() => !pending(question))).toBe(true)
  })
})
