import { createMCPClient, type MCPClient } from '@ai-sdk/mcp'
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
  /** Time left from the whole custom-app connection budget. */
  connectTimeoutMs?: number
}

/** How long a custom app that timed out is skipped before trying again. */
const MCP_SLOW_FAILURE_REST_MS = 60_000
const slowFailures = new Map<
  string,
  { until: number; transport: McpTransportType }
>()

function isMcpSlowFailureRest(
  url: string,
  now: number = Date.now(),
): McpTransportType | undefined {
  const failure = slowFailures.get(url)
  if (!failure) return undefined
  if (failure.until > now) return failure.transport
  slowFailures.delete(url)
  return undefined
}

function rememberMcpSlowFailure(url: string, transport: McpTransportType) {
  const now = Date.now()
  for (const [key, failure] of slowFailures) {
    if (failure.until <= now) slowFailures.delete(key)
  }
  slowFailures.set(url, {
    until: now + MCP_SLOW_FAILURE_REST_MS,
    transport,
  })
}

function forgetMcpSlowFailure(url: string) {
  slowFailures.delete(url)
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
  /** Test seam for the probe and connect deadlines. */
  probeTimeoutMs?: number
  connectBudgetMs?: number
}

export interface McpClientBundle {
  clients: Array<{ close(): Promise<void> }>
  tools: ToolSet
  /** Each connected server's own tools, before names are made unique. */
  toolsByServer: Array<{ name: string; tools: ToolSet }>
  /** URLs of the optional servers that did not connect. */
  unavailable: string[]
  /** Re-reads the custom apps' tool lists; true when one changed. */
  customToolsChanged?: (signal?: AbortSignal) => Promise<boolean>
}

type McpClientHandle =
  | Pick<MCPClient, 'close' | 'listTools'>
  | { close(): Promise<void> }

const TOOL_LIST_CHECK_TIMEOUT_MS = 1_000
/** Wait before probing a custom app whose tool list could not be read. */
const TOOL_LIST_CHECK_REST_MS = 30_000

/** A raw tool definition as the server sends it, for change detection. */
type ToolDefinition = { name?: string }

async function listToolDefinitions(
  client: McpClientHandle,
  timeoutMs: number,
  abortSignal?: AbortSignal,
): Promise<ToolDefinition[]> {
  if (!('listTools' in client) || typeof client.listTools !== 'function') {
    throw new Error('This MCP client cannot list its tools again.')
  }
  const timeoutSignal = AbortSignal.timeout(Math.max(1, timeoutMs))
  const signal = abortSignal
    ? AbortSignal.any([timeoutSignal, abortSignal])
    : timeoutSignal
  const definitions: ToolDefinition[] = []
  let cursor: string | undefined
  do {
    const page = await client.listTools({
      params: cursor === undefined ? undefined : { cursor },
      options: { signal },
    })
    definitions.push(...(page.tools as ToolDefinition[]))
    cursor = page.nextCursor
  } while (cursor)
  return definitions
}

function toolDefinitionsSignature(
  definitions: readonly ToolDefinition[],
): string {
  return definitions
    .map((tool) => JSON.stringify(tool))
    .sort()
    .join('\n')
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
    const probeStarted = performance.now()
    const transports = await Promise.all(
      servers.map(
        async (s) =>
          isMcpSlowFailureRest(s.url) ??
          (await detectMcpTransport(s.url, deps.probeTimeoutMs)),
      ),
    )
    const budget = deps.connectBudgetMs ?? TIMEOUTS.MCP_CLIENT_CONNECT
    const remaining = Math.max(
      1,
      Math.round(budget - (performance.now() - probeStarted)),
    )
    for (let i = 0; i < servers.length; i++) {
      specs.push({
        name: `custom-${servers[i].name}`,
        appName: servers[i].name,
        url: servers[i].url,
        transport: transports[i],
        connectTimeoutMs: remaining,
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
): Promise<{
  client: McpClientHandle
  tools: ToolSet
} | null> {
  const timeout =
    deps.timeoutMs ?? spec.connectTimeoutMs ?? TIMEOUTS.MCP_CLIENT_CONNECT
  const manageFailureCache = !deps.create
  const logContext = {
    name: spec.name,
    url: summarizeMcpUrl(spec.url),
    transport: spec.transport,
    timeoutMs: timeout,
  }
  if (manageFailureCache && !spec.required && isMcpSlowFailureRest(spec.url)) {
    logger.debug('Skipping MCP client during recent timeout rest', logContext)
    return null
  }
  const startedAt = performance.now()
  const deadline = startedAt + timeout
  const withinBudget = <T>(work: Promise<T>, label: string): Promise<T> => {
    const remaining = Math.max(0, deadline - performance.now())
    if (remaining <= 0)
      return Promise.reject(new Error(`${label} timed out after ${timeout}ms`))
    let timer: ReturnType<typeof setTimeout> | undefined
    return Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${timeout}ms`)),
          remaining,
        )
      }),
    ]).finally(() => {
      if (timer !== undefined) clearTimeout(timer)
    })
  }
  logger.debug('Connecting MCP client', logContext)
  let connectedClient: McpClientHandle | undefined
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
    const client = await withinBudget(connecting, 'MCP client connect')
    connectedClient = client
    const clientTools = await withinBudget(client.tools(), 'MCP client.tools()')
    forgetMcpSlowFailure(spec.url)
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
      elapsedMs: Math.round(performance.now() - startedAt),
      error: error instanceof Error ? error.message : String(error),
    })
    const timedOut = error instanceof Error && /timed out/i.test(error.message)
    if (manageFailureCache && !spec.required && timedOut) {
      rememberMcpSlowFailure(spec.url, spec.transport)
    }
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
  if (isMcpSlowFailureRest(url)) return false
  const transport = await detectMcpTransport(url)
  const connected = await connectMcpClient({ name: 'custom', url, transport })
  void connected?.client.close().catch(() => undefined)
  return connected !== null
}

function isMcpSessionExpiredError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return (
    /MCP session expired/i.test(error.message) ||
    /no valid session id/i.test(error.message)
  )
}

/**
 * Keeps a custom app's tools usable after its server restarts and forgets the
 * old MCP session id: on that error it starts a fresh client once and retries.
 */
function withReconnectingMcpTools(
  spec: McpServerSpec,
  initial: { client: McpClientHandle; tools: ToolSet },
): {
  client: { close(): Promise<void> }
  tools: ToolSet
  readToolDefinitions: (
    timeoutMs: number,
    signal?: AbortSignal,
  ) => Promise<ToolDefinition[] | undefined>
} {
  let current = initial
  let pending:
    | Promise<{ client: McpClientHandle; tools: ToolSet } | null>
    | undefined
  let closed = false
  const reconnect = async (
    connectTimeoutMs?: number,
    manageFailureCache = true,
  ) => {
    if (closed) return null
    if (!pending) {
      pending = (
        manageFailureCache
          ? connectMcpClient({ ...spec, connectTimeoutMs })
          : connectMcpClient(
              { ...spec, connectTimeoutMs },
              { create: createMCPClient },
            )
      )
        .then(async (next) => {
          if (!next) return null
          if (closed) {
            await next.client.close().catch(() => undefined)
            return null
          }
          const old = current
          current = next
          void old.client.close().catch(() => undefined)
          return next
        })
        .catch(() => null)
        .finally(() => {
          pending = undefined
        })
    }
    return pending
  }
  const tools: ToolSet = {}
  for (const [name, tool] of Object.entries(initial.tools)) {
    const originalExecute = tool.execute
    if (!originalExecute) {
      tools[name] = tool
      continue
    }
    tools[name] = {
      ...tool,
      execute: async (
        ...args: Parameters<NonNullable<typeof originalExecute>>
      ) => {
        const activeExecute = current.tools[name]?.execute as
          | typeof originalExecute
          | undefined
        if (!activeExecute) throw new Error(`MCP tool "${name}" is gone`)
        try {
          return await activeExecute(...args)
        } catch (error) {
          if (!isMcpSessionExpiredError(error)) throw error
          const next = await reconnect()
          const nextExecute = next?.tools[name]?.execute as
            | typeof originalExecute
            | undefined
          if (!nextExecute) throw error
          return await nextExecute(...args)
        }
      },
    }
  }
  return {
    client: {
      async close() {
        closed = true
        if (pending) await pending.catch(() => null)
        await current.client.close().catch(() => undefined)
      },
    },
    tools,
    async readToolDefinitions(timeoutMs, signal) {
      if (closed || signal?.aborted) return undefined
      const deadline = Date.now() + timeoutMs
      const left = () => Math.max(1, deadline - Date.now())
      const work = (async () => {
        try {
          return await listToolDefinitions(current.client, left(), signal)
        } catch (error) {
          if (signal?.aborted || !isMcpSessionExpiredError(error))
            return undefined
          // The change check must not mark the app as slow-failing for long.
          const next = await reconnect(left(), false)
          if (!next || signal?.aborted) return undefined
          try {
            return await listToolDefinitions(next.client, left(), signal)
          } catch {
            return undefined
          }
        }
      })()
      let timer: ReturnType<typeof setTimeout> | undefined
      let onAbort: (() => void) | undefined
      const races: Array<Promise<ToolDefinition[] | undefined>> = [
        work,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), timeoutMs)
        }),
      ]
      if (signal) {
        races.push(
          new Promise<undefined>((resolve) => {
            onAbort = () => resolve(undefined)
            signal.addEventListener('abort', onAbort, { once: true })
          }),
        )
      }
      try {
        return await Promise.race(races)
      } finally {
        if (timer !== undefined) clearTimeout(timer)
        if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      }
    },
  }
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
  const initialSignatures = await Promise.all(
    results.map(async (result, index) => {
      const spec = specs[index]
      if (!result || spec.required) return undefined
      try {
        return toolDefinitionsSignature(
          await listToolDefinitions(result.client, TOOL_LIST_CHECK_TIMEOUT_MS),
        )
      } catch {
        return undefined
      }
    }),
  )
  const toolChangeChecks: Array<(signal?: AbortSignal) => Promise<boolean>> = []
  for (const [index, result] of results.entries()) {
    if (result) {
      const spec = specs[index]
      if (spec.required) {
        clients.push(result.client)
        toolsByServer.push({
          name: spec.name,
          tools: result.tools,
        })
        continue
      }
      const managed = withReconnectingMcpTools(spec, result)
      clients.push(managed.client)
      toolsByServer.push({
        name: spec.appName ?? spec.name.replace(/^custom-/, ''),
        tools: managed.tools,
      })
      let signature = initialSignatures[index]
      let retryAt = 0
      toolChangeChecks.push(async (signal) => {
        if (signal?.aborted || Date.now() < retryAt) return false
        const current = await managed.readToolDefinitions(
          TOOL_LIST_CHECK_TIMEOUT_MS,
          signal,
        )
        if (current === undefined) {
          if (!signal?.aborted) {
            retryAt = Date.now() + TOOL_LIST_CHECK_REST_MS
          }
          return false
        }
        const nextSignature = toolDefinitionsSignature(current)
        // A slow or failed first read is retried as the baseline later.
        if (signature === undefined) {
          signature = nextSignature
          return false
        }
        return nextSignature !== signature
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

  return {
    clients,
    tools,
    toolsByServer,
    unavailable,
    ...(toolChangeChecks.length > 0 && {
      customToolsChanged: async (signal?: AbortSignal) =>
        (
          await Promise.all(
            toolChangeChecks.map((check) => check(signal).catch(() => false)),
          )
        ).some(Boolean),
    }),
  }
}
