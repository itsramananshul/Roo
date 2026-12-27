/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * What the model is told about the folder the user picked, next to the
 * filesystem tools it really gets in each access mode.
 */

import { afterAll, beforeAll, expect, it } from 'bun:test'
import type { ChatAccessMode } from '@roo/shared/schemas/agent'
import { Hono } from 'hono'
import { AiSdkAgent } from '../../src/agent/ai-sdk-agent'
import { createMcpRoutes } from '../../src/api/routes/mcp'
import { BrowserMcpModule } from '../../src/api/services/mcp/browser-mcp-module'

const FOLDER = '/tmp/roo-picked-folder'

let browserMcp: BrowserMcpModule
let mcpServer: ReturnType<typeof Bun.serve>

beforeAll(() => {
  browserMcp = new BrowserMcpModule({
    version: '0',
    browserSession: { pages: { list: async () => [] } },
    conversationRuns: { activeRun: () => undefined },
  } as never)
  const app = new Hono().route('/mcp', createMcpRoutes({ browserMcp } as never))
  mcpServer = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: app.fetch })
})

afterAll(() => mcpServer.stop(true))

/** The system prompt and tools of one request to a stand-in model. */
async function firstRequest(accessMode: ChatAccessMode) {
  const seen = { system: '', tools: [] as string[] }
  const model = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(incoming) {
      const { messages, tools } = (await incoming.json()) as {
        messages: { role: string; content: string }[]
        tools: { function: { name: string } }[]
      }
      seen.system = messages
        .filter(({ role }) => role === 'system')
        .map(({ content }) => content)
        .join('\n')
      seen.tools = tools.map((tool) => tool.function.name)
      const chunk = {
        id: 'x',
        object: 'chat.completion.chunk',
        created: 0,
        model: 'm',
        choices: [
          { index: 0, finish_reason: 'stop', delta: { content: 'ok' } },
        ],
      }
      return new Response(
        `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,
        {
          headers: { 'Content-Type': 'text/event-stream' },
        },
      )
    },
  })
  const conversationId = crypto.randomUUID()
  const lease = browserMcp.createLease({
    conversationId,
    source: 'chat',
    readOnly: false,
    accessMode,
  } as never)
  const agent = await AiSdkAgent.create({
    serverPort: Number(mcpServer.port),
    browserToolLeaseToken: lease.token,
    resolvedConfig: {
      conversationId,
      accessMode,
      workingDir: FOLDER,
      provider: 'openai-compatible',
      model: 'm',
      baseUrl: `http://127.0.0.1:${model.port}/v1`,
      contextWindowSize: 200_000,
    },
  })
  try {
    const run = await agent.toolLoopAgent.stream({ prompt: 'Read notes.txt.' })
    await run.consumeStream()
  } finally {
    await agent.dispose()
    model.stop(true)
  }
  return seen
}

it.each(['auto', 'manual', 'full'] as const)(
  'names the picked folder in %s mode',
  async (accessMode) => {
    const { system, tools } = await firstRequest(accessMode)
    expect(tools).toContain('filesystem_read')
    expect(system).toContain(`Working directory: ${FOLDER}`)
    expect(system).not.toContain('no filesystem workspace')
    expect(system).not.toContain('do not have a filesystem workspace')
    // Auto leaves the disk alone, and the model is told so.
    const canWrite = tools.includes('filesystem_write')
    expect(canWrite).toBe(accessMode !== 'auto')
    expect(system.includes('You can read and search files here')).toBe(
      !canWrite,
    )
  },
)
