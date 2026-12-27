import { createMCPClient } from '@ai-sdk/mcp'
import { TIMEOUTS } from '@roo/shared/constants/timeouts'
import type { BrowserContext } from '@roo/shared/schemas/browser-context'
import type { ToolSet } from 'ai'
import { ROO_TOOL_LEASE_HEADER } from '../lib/browser-tool-lease'
import { logger } from '../lib/logger'
import {
  detectMcpTransport,
  forgetMcpTransport,
  type McpTransportType,
} from '../lib/mcp-transport-detect'
import { createMcpFetch } from './mcp-fetch'
import { resolveMcpToolNames } from './mcp-tool-names'

export interface McpServerSpec {
  name: string
  /** The app name shown to the user, used when tool names clash. */
  appName?: string
  url: string
  transport: McpTransportType
  headers?: Record<string, string>
  /** A required server failing to connect aborts agent construction. */
  required?: boolean
}

export interface InternalBrowserMcpSpecInput {
  serverPort: number
  leaseToken: string
  readOnly: boolean
}

export interface McpServerSpecDeps {
  browserContext?: BrowserContext
  /** URLs of custom servers to leave out. */
  skipMcpServers?: readonly string[]
}

export interface McpClientBundle {
  clients: Array<{ close(): Promise<void> }>
  tools: ToolSet
  /** Each connected server's own tools, before names are made unique. */
  toolsByServer: Array<{ name: string; tools: ToolSet }>
  /** URLs of the optional servers that did not connect. */
  unavailable: string[]
}

/** Builds the sole production browser-tool connection used by Roo chat. */
export function buildInternalBrowserMcpSpec(
  input: InternalBrowserMcpSpecInput,
): McpServerSpec {
  const query = new URLSearchParams({ structured: '1' })
  if (input.readOnly) query.set('read_only', '1')
  return {
    name: 'roo',
    url: `http://127.0.0.1:${input.serverPort}/mcp?${query.toString()}`,
    transport: 'streamable-http',
    headers: { [ROO_TOOL_LEASE_HEADER]: input.leaseToken },
    required: true,
  }
}

function summarizeMcpUrl(value: string): string {
  try {
    const url = new URL(value)
    return `${url.origin}${url.pathname}`
  } catch {
    return '(invalid url)'
  }
}

/** Builds custom MCP server specs from browser context. */
export async function buildMcpServerSpecs(
  deps: McpServerSpecDeps,
): Promise<McpServerSpec[]> {
  const specs: McpServerSpec[] = []

  const servers = (deps.browserContext?.customMcpServers ?? []).filter(
    (server) => !deps.skipMcpServers?.includes(server.url),
  )
  if (servers.length > 0) {
    logger.debug('Resolving custom MCP server transports', {
      count: servers.length,
      serverNames: servers.map((server) => server.name),
    })
    const transports = await Promise.all(
      servers.map((s) => detectMcpTransport(s.url)),
    )
    for (let i = 0; i < servers.length; i++) {
      specs.push({
        name: `custom-${servers[i].name}`,
        appName: servers[i].name,
        url: servers[i].url,
        transport: transports[i],
      })
    }
    logger.debug('Custom MCP server specs resolved', {
      count: specs.length,
      specs: specs.map((spec) => ({
        name: spec.name,
        url: summarizeMcpUrl(spec.url),
        transport: spec.transport,
      })),
    })
  }

  return specs
}

/** Exported for tests, which inject the client factory and timeout. */
export async function connectMcpClient(
  spec: McpServerSpec,
  deps: {
    create?: typeof createMCPClient
    timeoutMs?: number
  } = {},
): Promise<{ client: { close(): Promise<void> }; tools: ToolSet } | null> {
  const timeout = deps.timeoutMs ?? TIMEOUTS.MCP_CLIENT_CONNECT
  const logContext = {
    name: spec.name,
    url: summarizeMcpUrl(spec.url),
    transport: spec.transport,
    timeoutMs: timeout,
  }
  logger.debug('Connecting MCP client', logContext)
  let connectedClient: { close(): Promise<void> } | undefined
  let connecting: ReturnType<typeof createMCPClient> | undefined
  try {
    connecting = (deps.create ?? createMCPClient)({
      transport: {
        type: spec.transport === 'sse' ? 'sse' : 'http',
        url: spec.url,
        headers: spec.headers,
        fetch: createMcpFetch(spec.transport),
      },
    })
    const client = await Promise.race([
      connecting,
      new Promise<never>((_, reject) =>
        setTimeout(
          () =>
            reject(
              new Error(`MCP client connect timed out after ${timeout}ms`),
            ),
          timeout,
        ),
      ),
    ])
    connectedClient = client
    const clientTools = await Promise.race([
      client.tools(),
      new Promise<never>((_, reject) =>
        setTimeout(
          () =>
            reject(
              new Error(`MCP client.tools() timed out after ${timeout}ms`),
            ),
          timeout,
        ),
      ),
    ])
    logger.debug('MCP client connected', {
      ...logContext,
      toolCount: Object.keys(clientTools).length,
    })
    // Cast keeps the call green when this package compiles in a
    // workspace that also has zod v4 present. The two zod majors export
    // compatible runtime values but TypeScript's inferred type for
    // `client.tools()` widens from `ZodType<never>` to
    // `ZodType<unknown>` in that resolution context, which the AI
    // SDK's strict `ToolSet` rejects. The cast is shape-correct;
    // `clientTools` IS a `ToolSet` at runtime.
    return { client, tools: clientTools as ToolSet }
  } catch (error) {
    // A transport can connect successfully and then fail during tools/list.
    // Close the partial client without waiting: a frozen server must not hold
    // up the message past the connection limit.
    void connectedClient?.close().catch(() => undefined)
    // A connect that lost the race to the timeout may still succeed later;
    // nobody else holds that client, so close it when it arrives.
    if (!connectedClient) {
      void connecting?.then((late) => late.close()).catch(() => undefined)
    }
    const message = spec.required
      ? 'Failed to connect required MCP client'
      : 'Failed to connect MCP client, skipping'
    logger.warn(message, {
      ...logContext,
      error: error instanceof Error ? error.message : String(error),
    })
    if (spec.required) {
      throw new Error(`Required MCP server "${spec.name}" is unavailable.`, {
        cause: error,
      })
    }
    forgetMcpTransport(spec.url)
    return null
  }
}

/** Whether a custom MCP server connects and lists its tools now. */
export async function canConnectMcpServer(url: string): Promise<boolean> {
  const transport = await detectMcpTransport(url)
  const connected = await connectMcpClient({ name: 'custom', url, transport })
  void connected?.client.close().catch(() => undefined)
  return connected !== null
}

/** Connects MCP servers and returns their merged toolset. */
export async function createMcpClients(
  specs: McpServerSpec[],
): Promise<McpClientBundle> {
  const clients: Array<{ close(): Promise<void> }> = []
  const toolsByServer: Array<{ name: string; tools: ToolSet }> = []

  if (specs.length > 0) {
    logger.debug('Creating MCP clients', {
      count: specs.length,
      serverNames: specs.map((spec) => spec.name),
    })
  }
  // Connections are parallel, but ownership transfers only if the whole batch
  // settles successfully. A required failure must close siblings that happened
  // to connect first instead of leaking transports during agent construction.
  const settled = await Promise.allSettled(
    specs.map((spec) => connectMcpClient(spec)),
  )
  const rejected = settled.find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  )
  if (rejected) {
    await Promise.allSettled(
      settled.flatMap((result) =>
        result.status === 'fulfilled' && result.value
          ? [result.value.client.close()]
          : [],
      ),
    )
    throw rejected.reason
  }
  const results = settled.flatMap((result) =>
    result.status === 'fulfilled' ? [result.value] : [],
  )
  const unavailable: string[] = []
  for (const [index, result] of results.entries()) {
    if (result) {
      const spec = specs[index]
      clients.push(result.client)
      toolsByServer.push({
        name: spec.appName ?? spec.name.replace(/^custom-/, ''),
        tools: result.tools,
      })
    } else {
      unavailable.push(specs[index].url)
    }
  }
  const resolved = resolveMcpToolNames(toolsByServer)
  const tools = resolved.tools
  if (resolved.renamed.length > 0) {
    logger.debug('MCP tools renamed to avoid name collisions', {
      renamed: resolved.renamed,
    })
  }
  if (specs.length > 0) {
    logger.debug('MCP clients created', {
      requestedCount: specs.length,
      connectedCount: clients.length,
      toolCount: Object.keys(tools).length,
    })
  }

  return { clients, tools, toolsByServer, unavailable }
}
