/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { TIMEOUTS } from '@roo/shared/constants/timeouts'

/**
 * The fetch an MCP client uses. The client waits for the server's answer when
 * it ends its session, for as long as that takes, so a server that no longer
 * answers would hold up whoever closes the client.
 */
export function createMcpFetch(): typeof fetch {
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
    return fetch(input, init)
  }
  return mcpFetch as typeof fetch
}
