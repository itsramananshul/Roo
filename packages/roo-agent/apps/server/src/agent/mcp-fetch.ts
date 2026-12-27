/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { TIMEOUTS } from '@roo/shared/constants/timeouts'
import type { McpTransportType } from '../lib/mcp-transport-detect'

type RequestId = string | number

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const MAX_REDIRECTS = 5

/** Only the same host, or an upgrade from http to https on that host. */
export function isSafeMcpRedirect(from: URL, to: URL): boolean {
  if (to.protocol !== 'http:' && to.protocol !== 'https:') return false
  if (to.hostname.toLowerCase() !== from.hostname.toLowerCase()) return false
  if (from.protocol === 'https:' && to.protocol !== 'https:') return false
  if (to.port !== from.port) return false
  return true
}

/** fetch that follows only safe redirects, keeping headers on this host. */
async function fetchFollowingSafeRedirects(
  input: Parameters<typeof fetch>[0],
  init: RequestInit = {},
): Promise<Response> {
  const request =
    typeof input === 'string' || input instanceof URL ? undefined : input
  let url: string
  if (typeof input === 'string') url = input
  else if (input instanceof URL) url = input.href
  else url = input.url
  let current: RequestInit = request
    ? {
        ...init,
        method: init.method ?? request.method,
        headers: init.headers ?? request.headers,
        body:
          init.body ?? (request.body ? await request.arrayBuffer() : undefined),
        signal: init.signal !== undefined ? init.signal : request.signal,
        redirect: 'manual',
      }
    : { ...init, redirect: 'manual' }
  for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
    const response = await fetch(url, current)
    if (!REDIRECT_STATUSES.has(response.status)) return response
    const location = response.headers.get('location')
    if (!location) return response
    const from = new URL(url)
    const to = new URL(location, from)
    if (!isSafeMcpRedirect(from, to)) {
      await response.body?.cancel().catch(() => undefined)
      throw new TypeError(`MCP redirect to ${to.origin} is not allowed`)
    }
    await response.body?.cancel().catch(() => undefined)
    url = to.href
    const method = (current.method ?? 'GET').toUpperCase()
    if (
      response.status === 303 ||
      ((response.status === 301 || response.status === 302) &&
        method === 'POST')
    ) {
      const headers = new Headers(current.headers)
      headers.delete('content-type')
      headers.delete('content-length')
      current = { ...current, method: 'GET', body: undefined, headers }
    }
  }
  throw new TypeError('MCP redirect limit exceeded')
}

/** The id of the JSON-RPC request in a body; none for a notification. */
function requestId(body: unknown): RequestId | undefined {
  if (typeof body !== 'string') return undefined
  const message = JSON.parse(body) as { id?: RequestId; method?: string }
  return message.method === undefined ? undefined : message.id
}

/**
 * Ends an event stream with an error for every request it was to answer. The
 * client ignores the error for a request that was already answered.
 */
function reportLostRequests(
  response: Response,
  requests: ReadonlySet<RequestId>,
): Response {
  if (!response.body) return response
  const reader = response.body.getReader()
  const end = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    // The blank line ends an event that was cut off halfway.
    const events = [...requests].map(
      (id) =>
        `\n\ndata: ${JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: {
            code: -32000,
            message: 'The connection to the app was lost before it answered.',
          },
        })}\n\n`,
    )
    controller.enqueue(new TextEncoder().encode(events.join('')))
    controller.close()
  }
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) end(controller)
        else controller.enqueue(value)
      } catch (error) {
        const stopped = error instanceof Error && error.name === 'AbortError'
        if (stopped || requests.size === 0) controller.error(error)
        else end(controller)
      }
    },
    cancel: (reason) => reader.cancel(reason),
  })
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
}

/**
 * The fetch an MCP client uses. The client itself waits without end in two
 * cases where no answer can come any more:
 * - It ends its session and the server no longer answers, which would hold up
 *   whoever closes the client.
 * - The event stream that was to bring an answer ends or breaks without it.
 */
export function createMcpFetch(transport: McpTransportType): typeof fetch {
  // With `sse`, one stream opened at the start brings every answer.
  const sent = new Set<RequestId>()
  const mcpFetch = async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ): Promise<Response> => {
    if (init?.method === 'DELETE') {
      const limit = AbortSignal.timeout(TIMEOUTS.MCP_CLIENT_CLOSE)
      return fetchFollowingSafeRedirects(input, {
        ...init,
        signal: init.signal ? AbortSignal.any([init.signal, limit]) : limit,
      })
    }
    const id = init?.method === 'POST' ? requestId(init.body) : undefined
    if (transport === 'sse') {
      if (id !== undefined) sent.add(id)
      const response = await fetchFollowingSafeRedirects(input, init)
      return init?.method === 'POST'
        ? response
        : reportLostRequests(response, sent)
    }
    const response = await fetchFollowingSafeRedirects(input, init)
    const isStream = response.headers
      .get('content-type')
      ?.includes('text/event-stream')
    return id !== undefined && isStream
      ? reportLostRequests(response, new Set([id]))
      : response
  }
  return mcpFetch as typeof fetch
}
