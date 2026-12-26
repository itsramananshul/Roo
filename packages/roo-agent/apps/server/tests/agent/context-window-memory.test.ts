import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { AiSdkAgent } from '../../src/agent/ai-sdk-agent'
import { createMcpRoutes } from '../../src/api/routes/mcp'
import { BrowserMcpModule } from '../../src/api/services/mcp/browser-mcp-module'

const STEPS = 8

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

/**
 * Runs a task of eight tool calls on a stand-in model that reports its prompt
 * size, and returns how many tool results it was shown before each request.
 */
async function resultsShown(contextWindowSize: number): Promise<number[]> {
  const shown: number[] = []
  const chunk = (choice: object, promptTokens?: number) =>
    `data: ${JSON.stringify({
      id: 'x',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'm',
      choices: [{ index: 0, finish_reason: null, delta: {}, ...choice }],
      ...(promptTokens && {
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: 30,
          total_tokens: promptTokens + 30,
        },
      }),
    })}\n\n`
  const model = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const text = await request.text()
      const { messages } = JSON.parse(text) as { messages: { role: string }[] }
      shown.push(messages.filter(({ role }) => role === 'tool').length)
      const step = shown.length
      const call = {
        index: 0,
        id: `call-${step}`,
        type: 'function',
        function: {
          name: 'navigate',
          arguments: JSON.stringify({
            page: 1,
            action: 'url',
            url: `https://example.com/${step}`,
          }),
        },
      }
      const working = step <= STEPS
      // Ollama counts about 4.5 characters a token in this request.
      const promptTokens = Math.round(text.length / 4.5)
      return new Response(
        chunk({ delta: working ? { tool_calls: [call] } : { content: 'ok' } }) +
          chunk(
            { finish_reason: working ? 'tool_calls' : 'stop' },
            promptTokens,
          ) +
          'data: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } },
      )
    },
  })
  const conversationId = crypto.randomUUID()
  const lease = browserMcp.createLease({
    conversationId,
    source: 'chat',
    readOnly: false,
    accessMode: 'full',
  } as never)
  const agent = await AiSdkAgent.create({
    serverPort: Number(mcpServer.port),
    browserToolLeaseToken: lease.token,
    resolvedConfig: {
      conversationId,
      accessMode: 'full',
      provider: 'openai-compatible',
      model: 'm',
      baseUrl: `http://127.0.0.1:${model.port}/v1`,
      contextWindowSize,
    },
  })
  try {
    const run = await agent.toolLoopAgent.stream({ prompt: 'Compare 8 pages.' })
    await run.consumeStream()
    return shown
  } finally {
    await agent.dispose()
    model.stop(true)
  }
}

describe('what a model still sees of its own work', () => {
  it.each([32_767, 32_768, 40_960, 49_152, 65_536])(
    'every step so far, with a context window of %d tokens',
    async (contextWindow) => {
      expect(await resultsShown(contextWindow)).toEqual([
        0, 1, 2, 3, 4, 5, 6, 7, 8,
      ])
    },
  )
})
