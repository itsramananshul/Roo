/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import {
  type CallToolResult,
  Client,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
  type Tool,
} from '@modelcontextprotocol/client'
import { TIMEOUTS } from '@roo/shared/constants/timeouts'
import { logger } from '../../../lib/logger'
import type { KlavisClient } from './client'
import type { KlavisStrataCache } from './strata-cache'
import type { KlavisSessionHandle } from './types'

/**
 * Agent work has no clock: only Stop ends a Klavis tool call. The agent hears
 * about one that takes long (lib/slow-app-calls.ts).
 */
const NO_TOOL_TIMEOUT_MS = 2_147_483_647

function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  let timerId: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<T>((_, reject) => {
    timerId = setTimeout(
      () => reject(new Error(`Klavis ${label} timed out`)),
      TIMEOUTS.KLAVIS_FETCH,
    )
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timerId))
}

export interface ConnectKlavisStrataSessionDeps {
  client: KlavisClient
  cache: KlavisStrataCache
  rooId: string
  servers: readonly string[]
}

interface StrataConnection {
  client: Client
  tools: Tool[]
  /** Calls still waiting for an answer; a replaced connection outlives them. */
  pending: number
}

async function openConnection(
  deps: ConnectKlavisStrataSessionDeps,
): Promise<StrataConnection> {
  const strata = await deps.cache.getOrFetch(
    deps.client,
    deps.rooId,
    deps.servers,
  )

  const client = new Client({
    name: 'roo-klavis-proxy',
    version: '1.0.0',
  })
  const transport = new StreamableHTTPClientTransport(
    new URL(strata.strataServerUrl),
  )
  try {
    await withTimeout(client.connect(transport), 'connect')
    const { tools } = await withTimeout(client.listTools(), 'listTools')
    return { client, tools, pending: 0 }
  } catch (error) {
    // The cached address may have been retired; the next attempt asks Klavis
    // for a fresh one instead of failing against it until the cache expires.
    deps.cache.invalidate(deps.rooId)
    void client.close().catch(() => {})
    throw error
  }
}

/**
 * MCP servers answer 404 to a request for a session they no longer have. The
 * request was refused, so nothing was carried out and it is safe to repeat.
 */
function isSessionEnded(error: unknown): boolean {
  return (
    error instanceof SdkHttpError &&
    error.code === SdkErrorCode.ClientHttpNotImplemented &&
    error.status === 404
  )
}

/**
 * Opens one MCP client session for the Roo-managed Klavis Strata server. When
 * the server has ended that session, the handle opens a new one and repeats the
 * refused call once, so tools handed out earlier keep working.
 */
export async function connectKlavisStrataSession(
  deps: ConnectKlavisStrataSessionDeps,
): Promise<KlavisSessionHandle> {
  let current = await openConnection(deps)
  let reopening: Promise<StrataConnection> | undefined
  let closed = false

  const callOn = async (
    connection: StrataConnection,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
  ) => {
    connection.pending++
    try {
      return (await connection.client.callTool(
        {
          name,
          arguments: args,
        },
        { signal, timeout: NO_TOOL_TIMEOUT_MS },
      )) as CallToolResult
    } finally {
      connection.pending--
      closeIfReplaced(connection)
    }
  }

  const closeIfReplaced = (connection: StrataConnection) => {
    if (connection === current || connection.pending > 0) return
    void connection.client.close().catch(() => {})
  }

  const reopen = async (): Promise<StrataConnection> => {
    // The address may have gone together with the session.
    deps.cache.invalidate(deps.rooId)
    const next = await openConnection(deps)
    if (closed) {
      await next.client.close().catch(() => {})
      throw new Error('Klavis session was closed')
    }
    const ended = current
    current = next
    closeIfReplaced(ended)
    logger.info('Klavis session had ended, opened a new one')
    return next
  }

  return {
    rooId: deps.rooId,
    get tools() {
      return current.tools
    },
    callTool: async (name, args, signal) => {
      const used = current
      try {
        return await callOn(used, name, args, signal)
      } catch (error) {
        if (closed || !isSessionEnded(error)) throw error
      }
      // Calls refused together share one new session.
      if (used === current) {
        reopening ??= reopen().finally(() => {
          reopening = undefined
        })
        await reopening
      }
      return callOn(current, name, args, signal)
    },
    close: () => {
      closed = true
      return current.client.close()
    },
  }
}
