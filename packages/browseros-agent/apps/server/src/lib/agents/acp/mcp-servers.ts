/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { AcpxMcpServerConfig } from '@browseros/acpx-ai-provider'
import type { BrowserContext } from '@browseros/shared/schemas/browser-context'
import { BROWSEROS_TOOL_LEASE_HEADER } from '../../browser-tool-lease'
import { MCP_CALL_BUDGET_QUERY_PARAM } from '../../mcp-call-budget'

const BROWSEROS_MCP_NAME = 'browseros'

export interface BuildAcpMcpServersInput {
  serverPort: number
  browserToolLeaseToken: string
  readOnly: boolean
  browserContext?: BrowserContext
  /**
   * The CLI's per-call ceiling minus a margin, for a CLI whose limit Roo cannot
   * lift (see mcp-tool-timeouts.ts). Long waits return before it.
   */
  toolCallBudgetMs?: number
}

export function buildAcpMcpServers(
  input: BuildAcpMcpServersInput,
): AcpxMcpServerConfig[] {
  const headers: Record<string, string> = {
    [BROWSEROS_TOOL_LEASE_HEADER]: input.browserToolLeaseToken,
  }
  const browserContext = input.browserContext
  const query = new URLSearchParams()
  if (input.readOnly) query.set('read_only', '1')
  if (input.toolCallBudgetMs !== undefined) {
    query.set(MCP_CALL_BUDGET_QUERY_PARAM, String(input.toolCallBudgetMs))
  }
  const queryString = query.toString() ? `?${query}` : ''

  const servers: AcpxMcpServerConfig[] = [
    {
      type: 'http',
      name: BROWSEROS_MCP_NAME,
      url: `http://127.0.0.1:${input.serverPort}/mcp${queryString}`,
      headers,
    },
  ]

  for (const server of browserContext?.customMcpServers ?? []) {
    if (server.name.trim().toLowerCase() === BROWSEROS_MCP_NAME) continue
    servers.push({
      type: 'http',
      name: server.name,
      url: server.url,
      headers: {},
    })
  }

  return servers
}
