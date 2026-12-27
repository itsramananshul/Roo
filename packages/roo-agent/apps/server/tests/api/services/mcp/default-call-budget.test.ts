import { describe, expect, it } from 'bun:test'
import { BrowserMcpModule } from '../../../../src/api/services/mcp/browser-mcp-module'
import { askUserBroker } from '../../../../src/lib/ask-user/ask-user-broker'

describe('an unleased MCP client without a call budget', () => {
  it('hands back a long ask_user before the 60 s MCP client timeout', async () => {
    const module = new BrowserMcpModule({
      version: 'test',
      browserSession: {} as never,
      conversationRuns: { activeRun: () => undefined },
      defaultCallBudgetMs: 40,
    })
    const server = module.createMcpServer() as unknown as {
      _registeredTools: Record<
        string,
        {
          handler: (
            args: Record<string, unknown>,
            extra?: { mcpReq?: { signal?: AbortSignal } },
          ) => Promise<unknown>
        }
      >
    }
    const question = 'Budget question?'
    const result = await Promise.race([
      server._registeredTools.ask_user?.handler(
        { question },
        { mcpReq: { signal: new AbortController().signal } },
      ),
      new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 500)),
    ])
    if (result === 'hung') throw new Error('ask_user waited without a budget')
    expect(JSON.stringify(result)).toContain('ask_user_wait')
    const request = askUserBroker
      .list()
      .find((open) => open.question === question)
    expect(request?.id).toBeString()
    if (request) askUserBroker.withdraw(request.id)
  })
})
