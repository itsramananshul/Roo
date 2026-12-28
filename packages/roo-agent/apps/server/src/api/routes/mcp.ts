/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import {
  createMcpHandler,
  isLegacyRequest,
  type McpRequestContext,
  WebStandardStreamableHTTPServerTransport,
} from '@modelcontextprotocol/server'
import { Hono } from 'hono'
import { logger } from '../../lib/logger'
import {
  MCP_CALL_BUDGET_QUERY_PARAM,
  parseMcpCallBudgetMs,
} from '../../lib/mcp-call-budget'
import { rejectBrowserFetch } from '../middleware/reject-browser-fetch'
import {
  type BrowserMcpModule,
  InvalidBrowserToolLeaseError,
  ROO_TOOL_LEASE_HEADER,
} from '../services/mcp/browser-mcp-module'
import type { Env } from '../types'

export { ROO_TOOL_LEASE_HEADER }

type CreateMcpTransportFn = (
  options: ConstructorParameters<
    typeof WebStandardStreamableHTTPServerTransport
  >[0],
) => InstanceType<typeof WebStandardStreamableHTTPServerTransport>

interface McpRouteDeps {
  browserMcp: Pick<
    BrowserMcpModule,
    'createMcpServer' | 'validateLeaseToken'
  > & {
    onToolListChanged?: (listener: () => void) => () => void
  } & Partial<Pick<BrowserMcpModule, 'endClientSession'>>
  createMcpTransport?: CreateMcpTransportFn
}

interface McpRequestLogContext extends Record<string, unknown> {
  leased: boolean
  requestedReadOnly: boolean
  includeStructuredContent: boolean
}

interface LegacyMessage {
  id?: unknown
  method?: unknown
  params?: { requestId?: unknown; reason?: unknown }
}

type LegacyTransport = InstanceType<
  typeof WebStandardStreamableHTTPServerTransport
>

interface LegacyCall {
  transport: LegacyTransport
  dispatched: boolean
  pendingCancel?: LegacyMessage
}

function requestIdKey(id: unknown): string {
  return typeof id === 'string' ? `s:${id}` : `n:${String(id)}`
}

function isLegacyRequestMessage(
  message: LegacyMessage,
): message is LegacyMessage & { id: string | number; method: string } {
  return (
    typeof message.method === 'string' &&
    (typeof message.id === 'string' || typeof message.id === 'number')
  )
}

async function readLegacyMessages(request: Request): Promise<LegacyMessage[]> {
  try {
    const text = await request.clone().text()
    if (!text.trim()) return []
    const parsed: unknown = JSON.parse(text)
    if (Array.isArray(parsed))
      return parsed.filter(
        (item): item is LegacyMessage =>
          typeof item === 'object' && item !== null,
      )
    return typeof parsed === 'object' && parsed !== null
      ? [parsed as LegacyMessage]
      : []
  } catch {
    return []
  }
}

/** Creates the Hono routes that expose Roo as a request-scoped MCP server. */
export function createMcpRoutes(deps: McpRouteDeps) {
  const app = new Hono<Env>()
  app.use('/*', rejectBrowserFetch())
  const makeMcpTransport =
    deps.createMcpTransport ??
    ((options) => new WebStandardStreamableHTTPServerTransport(options))

  /**
   * Legacy stateless requests each get their own transport, so a 2025-era
   * client's notifications/cancelled arrives at a different one. Calls are
   * indexed by the client's session id (or lease) and JSON-RPC request id so
   * only that client's call is stopped.
   */
  const legacyCalls = new Map<string, Map<string, LegacyCall>>()

  function legacyClientKey(
    request: Request,
    leaseToken: string | undefined,
  ): string | undefined {
    if (leaseToken) return `lease:${leaseToken}`
    const sessionId = request.headers.get('mcp-session-id')?.trim()
    return sessionId ? `session:${sessionId}` : undefined
  }

  function unregisterLegacyCall(
    clientKey: string | undefined,
    ids: readonly string[],
    transport: LegacyTransport,
  ): void {
    if (!clientKey) return
    const calls = legacyCalls.get(clientKey)
    if (!calls) return
    for (const id of ids) {
      if (calls.get(id)?.transport === transport) calls.delete(id)
    }
    if (calls.size === 0) legacyCalls.delete(clientKey)
  }

  // The URL selects response/catalog shape. Conversation permissions and
  // mutable context are resolved from the opaque, server-owned lease.
  function readScope(req: Request) {
    const url = new URL(req.url)
    const leaseToken =
      req.headers.get(ROO_TOOL_LEASE_HEADER)?.trim() || undefined
    const includeStructuredContent = url.searchParams.get('structured') === '1'
    const requestedReadOnly = url.searchParams.get('read_only') === '1'
    const toolCallBudgetMs = parseMcpCallBudgetMs(
      url.searchParams.get(MCP_CALL_BUDGET_QUERY_PARAM),
    )
    const logContext: McpRequestLogContext = {
      leased: leaseToken !== undefined,
      requestedReadOnly,
      includeStructuredContent,
    }
    return {
      leaseToken,
      includeStructuredContent,
      requestedReadOnly,
      toolCallBudgetMs,
      logContext,
    }
  }

  // One factory backs both eras: createMcpHandler's modern leg and the
  // hand-wired legacy JSON leg. The factory receives the request, so per-request
  // header scoping is preserved.
  const buildServer = (ctx: McpRequestContext) => {
    const scope = ctx.requestInfo
      ? readScope(ctx.requestInfo)
      : {
          leaseToken: undefined,
          includeStructuredContent: false,
          requestedReadOnly: false,
          toolCallBudgetMs: undefined,
        }
    return deps.browserMcp.createMcpServer({
      leaseToken: scope.leaseToken,
      requestedReadOnly: scope.requestedReadOnly,
      includeStructuredContent: scope.includeStructuredContent,
      ...(ctx.era === 'legacy' && { listChanged: false }),
      ...(scope.toolCallBudgetMs !== undefined && {
        toolCallBudgetMs: scope.toolCallBudgetMs,
      }),
    })
  }

  // Modern (2026-07-28) leg. `legacy: 'reject'` keeps 2025-era traffic off this
  // handler; isLegacyRequest routes those to the legacy JSON transport below,
  // which preserves the existing single-JSON (non-SSE) response shape that the
  // internal ACP client depends on.
  const modern = createMcpHandler(buildServer, { legacy: 'reject' })
  deps.browserMcp.onToolListChanged?.(() => modern.notify.toolsChanged())

  app.get('/', (c) => {
    // An MCP client asking for the event stream gets the spec's "no stream
    // here" answer; a 200 page makes official clients retry once a second.
    if (c.req.header('accept')?.includes('text/event-stream')) {
      return c.body(null, 405, { Allow: 'POST' })
    }
    return c.json({
      status: 'ok',
      message: 'MCP server is running. Use POST to interact.',
    })
  })

  // The client is done with its session, for example because its program closes.
  app.delete('/', (c) => {
    const sessionId = c.req.header('mcp-session-id')?.trim()
    if (!sessionId) return c.body(null, 400)
    deps.browserMcp.endClientSession?.(sessionId)
    return c.body(null, 204)
  })

  app.post('/', async (c) => {
    const raw = c.req.raw
    const { leaseToken, logContext } = readScope(raw)
    if (leaseToken) {
      try {
        // Modern createMcpHandler converts factory exceptions into a generic
        // 500, so preserve the module's typed authorization result at ingress.
        deps.browserMcp.validateLeaseToken(leaseToken)
      } catch (error) {
        if (error instanceof InvalidBrowserToolLeaseError) {
          return invalidLeaseResponse(error, logContext)
        }
        throw error
      }
    }

    logger.debug('MCP request received', logContext)

    try {
      // Legacy (2025-era) stays byte-for-byte identical: hand-wired stateless
      // transport with enableJsonResponse, so the internal ACP client keeps its
      // single-JSON responses. isLegacyRequest reads a clone, leaving `raw`
      // consumable by whichever leg serves the request.
      if (await isLegacyRequest(raw)) {
        const messages = await readLegacyMessages(raw)
        const clientKey = legacyClientKey(raw, leaseToken)
        const initializeRequested = messages.some(
          (message) => message.method === 'initialize',
        )
        // Deliver a cancellation to the transport that owns that call. The
        // SDK's Protocol aborts only that request handler's signal.
        for (const message of messages) {
          if (message.method !== 'notifications/cancelled' || !clientKey) {
            continue
          }
          const requestId = message.params?.requestId
          if (typeof requestId !== 'string' && typeof requestId !== 'number') {
            continue
          }
          const calls = legacyCalls.get(clientKey)
          const call = calls?.get(requestIdKey(requestId))
          if (!call) continue
          if (call.dispatched) {
            call.transport.onmessage?.(
              message as never,
              { request: raw } as never,
            )
          } else {
            // The owning request may not have read its body and dispatched
            // this call yet; hold it until the call reaches the protocol.
            call.pendingCancel = message
          }
        }

        const mcpServer = buildServer({ era: 'legacy', requestInfo: raw })
        const transport = makeMcpTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        })
        const cancellableIds = messages
          .filter(
            (message) =>
              isLegacyRequestMessage(message) &&
              message.method !== 'initialize',
          )
          .map((message) => requestIdKey(message.id))
        // A client that gives up on a call (ACP cancel, "steer now", its own
        // per-call limit) closes the request. Closing this request's server
        // aborts the tool's signal, so a wait, crawl or ask_user does not go
        // on holding the tab and the question with nobody left to read the
        // result. The modern leg's handler does the same. Each request owns
        // its server, so it is closed once the response is ready, too.
        let closed = false
        const teardown = () => {
          if (closed) return
          closed = true
          unregisterLegacyCall(clientKey, cancellableIds, transport)
          void Promise.resolve(transport.close?.()).catch(() => {})
          void Promise.resolve(mcpServer.close?.()).catch(() => {})
        }
        raw.signal?.addEventListener('abort', teardown, { once: true })
        const calls =
          clientKey && cancellableIds.length > 0
            ? (legacyCalls.get(clientKey) ?? new Map<string, LegacyCall>())
            : undefined
        if (calls && clientKey) {
          legacyCalls.set(clientKey, calls)
          for (const id of cancellableIds) {
            calls.set(id, { transport, dispatched: false })
          }
        }
        try {
          await mcpServer.connect(transport)
          if (calls && !closed) {
            const deliver = transport.onmessage
            transport.onmessage = (message, extra) => {
              deliver?.(message, extra)
              if (!isLegacyRequestMessage(message as LegacyMessage)) return
              const call = calls.get(
                requestIdKey((message as LegacyMessage).id),
              )
              if (!call || call.transport !== transport || call.dispatched) {
                return
              }
              call.dispatched = true
              const cancel = call.pendingCancel
              if (!cancel) return
              call.pendingCancel = undefined
              deliver?.(cancel as never, extra as never)
            }
          }
          logger.debug('MCP request transport connected', logContext)
          let response = await transport.handleRequest(raw)
          if (initializeRequested && response?.ok) {
            const headers = new Headers(response.headers)
            if (!headers.has('mcp-session-id')) {
              headers.set('mcp-session-id', crypto.randomUUID())
            }
            response = new Response(response.body, {
              status: response.status,
              statusText: response.statusText,
              headers,
            })
          }
          logger.debug('MCP request handled', {
            ...logContext,
            status: response?.status,
          })
          return response
        } finally {
          raw.signal?.removeEventListener('abort', teardown)
          teardown()
        }
      }

      // Modern (2026-07-28) requests: server/discover + stateless dispatch.
      const response = await modern.fetch(raw)
      logger.debug('MCP request handled', {
        ...logContext,
        status: response.status,
      })
      return response
    } catch (error) {
      if (error instanceof InvalidBrowserToolLeaseError) {
        return invalidLeaseResponse(error, logContext)
      }
      logger.error('Error handling MCP request', {
        ...logContext,
        error: error instanceof Error ? error.message : String(error),
      })

      return c.json(
        {
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null,
        },
        500,
      )
    }
  })

  return app
}

function invalidLeaseResponse(
  error: InvalidBrowserToolLeaseError,
  logContext: McpRequestLogContext,
): Response {
  logger.warn('MCP request rejected for invalid lease', logContext)
  return Response.json(
    {
      jsonrpc: '2.0',
      error: { code: -32001, message: error.message },
      id: null,
    },
    { status: 401 },
  )
}
