/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Detects MCP transport type by probing the server endpoint.
 *
 * Following MCP spec (2025-03-26): try Streamable HTTP first, fall back to SSE.
 * SSE transport is deprecated but still supported for older servers.
 *
 * @see https://modelcontextprotocol.io/specification/2025-03-26/basic/transports
 */

import { TIMEOUTS } from '@roo/shared/constants/timeouts'
import { logger } from './logger'

export type McpTransportType = 'streamable-http' | 'sse'

const CACHE_TTL_MS = 60 * 60 * 1000 // 1 hour

interface CachedTransport {
  transport: McpTransportType
  expiresAt: number
}

const transportCache = new Map<string, CachedTransport>()

/** Only the origin; paths and query strings can carry service secrets. */
function loggableUrl(value: string): string {
  try {
    return new URL(value).origin
  } catch {
    return '(invalid url)'
  }
}

/** Drops a remembered transport, which a failed connection puts in doubt. */
export function forgetMcpTransport(url: string): void {
  transportCache.delete(url)
}

export async function detectMcpTransport(
  url: string,
  probeTimeoutMs: number = TIMEOUTS.MCP_TRANSPORT_PROBE,
): Promise<McpTransportType> {
  const cached = transportCache.get(url)
  if (cached && Date.now() < cached.expiresAt) {
    return cached.transport
  }

  let transport: McpTransportType
  let shouldCache = true
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        // A ping, not initialize: it tells a Streamable HTTP endpoint from an
        // SSE-only one without creating a session the probe would leave open.
        method: 'ping',
      }),
      signal: AbortSignal.timeout(probeTimeoutMs),
    })

    const contentType = response.headers.get('content-type') ?? ''
    const isJsonResponse = contentType.includes('application/json')
    const isStreamResponse = contentType.includes('text/event-stream')

    // Release the connection — avoid leaking open streams (especially SSE)
    await response.body?.cancel()

    logger.debug('MCP transport probe response', {
      url: loggableUrl(url),
      status: response.status,
      contentType,
    })

    // An uninitialized Streamable HTTP server answers a ping with 400
    // ("Server not initialized" / session header required) or rejects its
    // headers with 406/415, still telling it apart from an SSE-only endpoint,
    // which rejects the POST with 404/405.
    if (
      (response.status === 200 && (isJsonResponse || isStreamResponse)) ||
      [400, 401, 403, 406, 415].includes(response.status) ||
      response.status >= 500
    ) {
      transport = 'streamable-http'
    } else {
      transport = 'sse'
    }
    if (response.status >= 500) shouldCache = false
  } catch (error) {
    logger.debug('MCP transport probe failed', {
      url: loggableUrl(url),
      error: error instanceof Error ? error.message : String(error),
    })
    const timedOut =
      error instanceof Error &&
      (error.name === 'TimeoutError' || error.name === 'AbortError')
    transport = timedOut ? 'streamable-http' : 'sse'
    shouldCache = false
  }

  if (shouldCache) {
    transportCache.set(url, {
      transport,
      expiresAt: Date.now() + CACHE_TTL_MS,
    })
  }
  logger.debug('Detected MCP transport', {
    url: loggableUrl(url),
    transport,
    cached: shouldCache,
  })
  return transport
}
