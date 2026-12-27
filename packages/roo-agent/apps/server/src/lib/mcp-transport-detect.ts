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

const INITIALIZE = {
  method: 'initialize',
  params: {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'roo-probe', version: '1.0.0' },
  },
}

/**
 * Ends a session the probe opened, before the real client connects: a server
 * may allow only one. Best effort, it says nothing about the transport.
 */
async function endSession(
  url: string,
  sessionId: string,
  signal: AbortSignal,
): Promise<void> {
  try {
    const response = await fetch(url, {
      method: 'DELETE',
      headers: { 'Mcp-Session-Id': sessionId },
      signal: AbortSignal.any([signal, AbortSignal.timeout(1_000)]),
    })
    await response.body?.cancel()
  } catch {
    // The server forgets the session by itself, as it had to before.
  }
}

/** Posts one JSON-RPC request and reads from the answer what the server speaks. */
async function probe(
  url: string,
  request: { method: string; params?: unknown },
  signal: AbortSignal,
): Promise<{ status: number; speaksHttp: boolean }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 0, ...request }),
    signal,
  })
  const { status } = response
  const contentType = response.headers.get('content-type') ?? ''
  let speaksHttp =
    (status === 200 &&
      /application\/json|text\/event-stream/.test(contentType)) ||
    status === 401 ||
    // Servers built with rmcp (Rust) answer so before `initialize`.
    status === 422 ||
    status >= 500
  if (status === 400) {
    // "Server not initialized" or "Missing session ID", as a JSON-RPC error.
    speaksHttp = (await response.text()).includes('"jsonrpc"')
  } else {
    // Release the connection — avoid leaking open streams (especially SSE)
    await response.body?.cancel()
  }
  const sessionId = response.headers.get('mcp-session-id')
  if (sessionId) await endSession(url, sessionId, signal)
  logger.debug('MCP transport probe response', {
    url: loggableUrl(url),
    method: request.method,
    status,
    contentType,
  })
  return { status, speaksHttp }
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
    const signal = AbortSignal.timeout(probeTimeoutMs)
    // A ping first: most servers show with it that they speak Streamable HTTP,
    // without opening a session the probe would leave behind.
    let answer = await probe(url, { method: 'ping' }, signal)
    // Any other refusal can come from either kind of server (a 404 or 405, a
    // 400 or 403 from something in front of it). Only `initialize` tells.
    if (!answer.speaksHttp) {
      answer = await probe(url, INITIALIZE, signal)
    }
    transport = answer.speaksHttp ? 'streamable-http' : 'sse'
    shouldCache = answer.status < 500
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
