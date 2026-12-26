/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { TIMEOUTS } from '@roo/shared/constants/timeouts'
import type { McpTransportType } from '../lib/mcp-transport-detect'

type RequestId = string | number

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
      return fetch(input, {
        ...init,
        signal: init.signal ? AbortSignal.any([init.signal, limit]) : limit,
      })
    }
    const id = init?.method === 'POST' ? requestId(init.body) : undefined
    if (transport === 'sse') {
      if (id !== undefined) sent.add(id)
      const response = await fetch(input, init)
      return init?.method === 'POST'
        ? response
        : reportLostRequests(response, sent)
    }
    const response = await fetch(input, init)
    const isStream = response.headers
      .get('content-type')
      ?.includes('text/event-stream')
    return id !== undefined && isStream
      ? reportLostRequests(response, new Set([id]))
      : response
  }
  return mcpFetch as typeof fetch
}
