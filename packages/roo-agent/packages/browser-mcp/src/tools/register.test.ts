import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { registerBrowserTools } from '@roo/browser-mcp/register'
import { BROWSER_TOOLS } from '@roo/browser-mcp/registry'
import { createMultiAgentBrowser } from './multi-agent-browser.test-support'

type RegisteredHandler = (
  args: Record<string, unknown>,
  extra?: {
    signal?: AbortSignal
    mcpReq?: { signal?: AbortSignal }
    sessionId?: string
    http?: { req?: Request }
  },
) => Promise<{
  content: unknown
  isError?: boolean
  structuredContent?: unknown
}>

function createFakeServer() {
  const handlers = new Map<string, RegisteredHandler>()
  const configs = new Map<
    string,
    {
      description: string
      inputSchema?: unknown
      outputSchema?: unknown
      annotations?: unknown
    }
  >()

  return {
    handlers,
    configs,
    server: {
      registerTool(
        name: string,
        config: {
          description: string
          inputSchema?: unknown
          outputSchema?: unknown
          annotations?: unknown
        },
        handler: RegisteredHandler,
      ) {
        configs.set(name, config)
        handlers.set(name, handler)
      },
    },
  }
}

function textOf(result: Awaited<ReturnType<RegisteredHandler>> | undefined) {
  if (!Array.isArray(result?.content)) return ''
  return result.content
    .filter(
      (item): item is { type: 'text'; text: string } =>
        typeof item === 'object' &&
        item !== null &&
        'type' in item &&
        item.type === 'text' &&
        'text' in item &&
        typeof item.text === 'string',
    )
    .map((item) => item.text)
    .join('\n')
}

describe('registerBrowserTools', () => {
  it('registers the shared browser tool surface', () => {
    const fake = createFakeServer()

    registerBrowserTools(
      fake.server as never,
      { pages: {} } as unknown as BrowserSession,
    )

    expect([...fake.handlers.keys()]).toEqual(
      BROWSER_TOOLS.map((tool) => tool.name),
    )
    expect(fake.configs.get('tabs')?.inputSchema).toBeDefined()
    const tabsSchema = fake.configs.get('tabs')?.inputSchema as
      | { shape: Record<string, unknown> }
      | undefined
    expect(Object.keys(tabsSchema?.shape ?? {}).sort()).toEqual([
      'action',
      'background',
      'page',
      'pages',
      'reason',
      'url',
    ])
    const windowsSchema = fake.configs.get('windows')?.inputSchema as
      | { shape: Record<string, unknown> }
      | undefined
    expect(Object.keys(windowsSchema?.shape ?? {}).sort()).toEqual([
      'action',
      'windowId',
    ])
    const actSchema = fake.configs.get('act')?.inputSchema as
      | { shape: Record<string, unknown> }
      | undefined
    expect(Object.keys(actSchema?.shape ?? {}).sort()).toEqual([
      'amount',
      'button',
      'clear',
      'clickCount',
      'diff',
      'direction',
      'endX',
      'endY',
      'fields',
      'key',
      'kind',
      'mark',
      'page',
      'ref',
      'repeat',
      'startX',
      'startY',
      'targetMark',
      'targetRef',
      'text',
      'value',
      'x',
      'y',
    ])
    expect(fake.configs.get('snapshot')?.annotations).toEqual({
      title: 'Snapshot accessibility tree',
      readOnlyHint: true,
    })
    expect(fake.configs.get('tabs')?.outputSchema).toBeUndefined()
    expect(fake.configs.get('run')?.outputSchema).toBeDefined()
  })

  it('preserves structured results when the option is omitted', async () => {
    const fake = createFakeServer()
    const session = {
      pages: { newPage: async () => 42 },
    } as unknown as BrowserSession

    registerBrowserTools(fake.server as never, session)

    const result = await fake.handlers.get('tabs')?.({ action: 'new' })

    expect(result?.structuredContent).toEqual({ page: 42 })
    expect(result).toHaveProperty('structuredContent')
  })

  it('omits ordinary structured results when explicitly disabled', async () => {
    const fake = createFakeServer()
    const debugLogs: Array<{
      message: string
      meta?: Record<string, unknown>
    }> = []
    const session = {
      pages: { newPage: async () => 42 },
    } as unknown as BrowserSession

    registerBrowserTools(
      fake.server as never,
      session,
      {},
      {
        includeStructuredContent: false,
        logger: {
          debug: (message, meta) => debugLogs.push({ message, meta }),
        },
      },
    )

    const result = await fake.handlers.get('tabs')?.({ action: 'new' })

    expect(result).not.toHaveProperty('structuredContent')
    expect(debugLogs.at(-1)).toEqual({
      message: 'MCP browser tool completed',
      meta: expect.objectContaining({ hasStructuredContent: false }),
    })
  })

  it('keeps schema-declared run structured in both modes', async () => {
    for (const includeStructuredContent of [undefined, false]) {
      const fake = createFakeServer()
      registerBrowserTools(
        fake.server as never,
        { pages: {} } as unknown as BrowserSession,
        {},
        { includeStructuredContent },
      )

      const result = await fake.handlers.get('run')?.({ code: 'return 42' })

      // Structured content stays present in both modes, but run output is
      // page-derived and untrusted, so its value/logs are fenced too (a
      // schema-bearing tool's structuredContent is model-visible).
      const structured = result?.structuredContent as {
        ok: boolean
        value?: string
        logs: string[]
      }
      expect(structured.ok).toBe(true)
      expect(structured.logs).toEqual([])
      expect(typeof structured.value).toBe('string')
      expect(structured.value).toContain('UNTRUSTED_PAGE_CONTENT')
      expect(structured.value).toContain('42')
    }
  })

  it('logs sampled registration and records failed tool executions', async () => {
    const fake = createFakeServer()
    const debugLogs: Array<{
      message: string
      meta?: Record<string, unknown>
    }> = []
    const infoLogs: Array<{ message: string; meta?: Record<string, unknown> }> =
      []
    const events: Array<Record<string, unknown>> = []
    const session = {
      pages: {
        newPage: async () => {
          throw new Error('tab creation failed')
        },
      },
    } as unknown as BrowserSession

    registerBrowserTools(
      fake.server as never,
      session,
      {},
      {
        logger: {
          debug: (message, meta) => debugLogs.push({ message, meta }),
          info: (message, meta) => infoLogs.push({ message, meta }),
        },
        onToolExecuted: (event) => events.push(event),
        shouldLogToolRegistration: () => true,
        source: 'unit-test',
      },
    )

    const result = await fake.handlers.get('tabs')?.({
      action: 'new',
      url: 'https://example.com',
    })

    expect(infoLogs).toEqual([
      {
        message: 'Registered browser MCP tools',
        meta: expect.objectContaining({
          count: BROWSER_TOOLS.length,
          source: 'unit-test',
        }),
      },
      {
        message: 'MCP browser tool returned error',
        meta: expect.objectContaining({
          toolName: 'tabs',
          source: 'unit-test',
          errorSummary: expect.objectContaining({
            contentCount: expect.any(Number),
            textBlockCount: expect.any(Number),
            textLength: expect.any(Number),
            lineCount: expect.any(Number),
          }),
        }),
      },
    ])
    expect(JSON.stringify(infoLogs)).not.toContain('tab creation failed')
    expect(debugLogs.map((log) => log.message)).toEqual([
      'MCP browser tool started',
      'MCP browser tool completed',
    ])
    expect(debugLogs[0]?.meta).toEqual(
      expect.objectContaining({
        toolName: 'tabs',
        source: 'unit-test',
        args: expect.objectContaining({
          action: 'new',
          urlOrigin: 'https://example.com',
        }),
      }),
    )
    expect(result?.isError).toBe(true)
    expect(textOf(result)).toContain('tab creation failed')
    expect(events).toEqual([
      expect.objectContaining({
        tool_name: 'tabs',
        success: false,
        source: 'unit-test',
      }),
    ])
    expect(events[0]?.duration_ms).toEqual(expect.any(Number))
  })

  it('fires lifecycle callbacks around browser tool execution', async () => {
    const fake = createFakeServer()
    let resolveNewPage: ((value: number) => void) | undefined
    const starts: Array<Record<string, unknown>> = []
    const ends: Array<Record<string, unknown>> = []
    const session = {
      pages: {
        newPage: () =>
          new Promise<number>((resolve) => {
            resolveNewPage = resolve
          }),
      },
    } as unknown as BrowserSession

    registerBrowserTools(
      fake.server as never,
      session,
      {},
      {
        onToolExecutionStart: (event) => starts.push(event),
        onToolExecutionEnd: (event) => ends.push(event),
        source: 'unit-test',
      },
    )

    const run = fake.handlers.get('tabs')?.({
      action: 'new',
      url: 'https://example.com',
    })
    await Promise.resolve()

    expect(starts).toEqual([{ tool_name: 'tabs', source: 'unit-test' }])
    expect(ends).toEqual([])

    resolveNewPage?.(42)
    await run

    expect(ends).toEqual([{ tool_name: 'tabs', source: 'unit-test' }])
  })

  it('delivers the session handle in _meta when the handler catch fires, never in structuredContent', async () => {
    const fake = createFakeServer()

    // Throw from the executor seam so the handler's own catch block runs (the
    // in-tool path returns isError instead of throwing). Regression for the
    // exception path leaking structuredContent: { session } (#2651).
    registerBrowserTools(
      fake.server as never,
      { pages: {} } as unknown as BrowserSession,
      {},
      {
        sessionIdentity: true,
        executor: async () => {
          throw new Error('boom')
        },
      },
    )

    const result = await fake.handlers.get('tabs')?.({ action: 'new' })

    expect(result?.isError).toBe(true)
    // The error text stays in content, never shadowed by the handle (#2651).
    expect(textOf(result)).toContain('boom')
    expect(result).not.toHaveProperty('structuredContent')
    const meta = (result as { _meta?: Record<string, unknown> })?._meta
    expect(typeof meta?.['roo/session']).toBe('string')
  })

  it('lets a client that passes its session handle keep the tab of its first call', async () => {
    const fake = createFakeServer()
    const browser = createMultiAgentBrowser()
    registerBrowserTools(
      fake.server as never,
      browser.session,
      {},
      { sessionIdentity: true },
    )
    const call = async (
      args: Record<string, unknown>,
      extra?: Parameters<RegisteredHandler>[1],
    ) => {
      const result = await fake.handlers.get('tabs')?.(args, extra)
      const meta = (result as { _meta?: Record<string, unknown> })._meta
      return { result, text: textOf(result), handle: meta?.['roo/session'] }
    }
    // The first call has no handle yet; its reply carries one.
    const first = await call({ action: 'new', url: 'https://a.example' })
    const other = await call({ action: 'new', url: 'https://b.example' })
    const pageOf = (text: string) => Number(text.match(/page (\d+)/)?.[1])

    const mine = { session: first.handle }
    expect((await call({ action: 'list', ...mine })).text).toContain(
      'https://a.example) [owner: yours]',
    )
    const closed = await call({
      action: 'close',
      page: pageOf(first.text),
      ...mine,
    })
    expect(closed.result?.isError).toBeFalsy()
    // Another client's first tab stays out of reach.
    const taken = await call({
      action: 'close',
      page: pageOf(other.text),
      ...mine,
    })
    expect(taken.result?.isError).toBe(true)
  })

  it('ties parallel first calls of one client to its MCP session id', async () => {
    const fake = createFakeServer()
    const browser = createMultiAgentBrowser()
    registerBrowserTools(
      fake.server as never,
      browser.session,
      {},
      { sessionIdentity: true },
    )
    const call = async (
      args: Record<string, unknown>,
      extra?: Parameters<RegisteredHandler>[1],
    ) => {
      const result = await fake.handlers.get('tabs')?.(args, extra)
      const meta = (result as { _meta?: Record<string, unknown> })._meta
      return { text: textOf(result), handle: meta?.['roo/session'] }
    }
    const extra = {
      http: {
        req: new Request('http://127.0.0.1/mcp', {
          headers: { 'mcp-session-id': 'client-session-1' },
        }),
      },
    }
    const [first, second] = await Promise.all([
      call({ action: 'new', url: 'https://a.example' }, extra),
      call({ action: 'new', url: 'https://b.example' }, extra),
    ])
    expect(first.handle).toBe('client-session-1')
    expect(second.handle).toBe('client-session-1')
    const listed = await call(
      { action: 'list', session: 'client-session-1' },
      extra,
    )
    expect(listed.text).toContain('https://a.example) [owner: yours]')
    expect(listed.text).toContain('https://b.example) [owner: yours]')
  })
})
