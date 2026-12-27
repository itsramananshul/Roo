/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { AcpxMcpServerConfig } from '@roo/acpx-ai-provider'
import type { BrowserContext } from '@roo/shared/schemas/browser-context'
import { ROO_TOOL_LEASE_HEADER } from '../../browser-tool-lease'
import { MCP_CALL_BUDGET_QUERY_PARAM } from '../../mcp-call-budget'
import {
  LEGACY_MCP_SERVER_NAME,
  ROO_MCP_SERVER_NAME,
} from '../../mcp-manager/manager'
import { detectMcpTransport } from '../../mcp-transport-detect'

const ROO_MCP_NAME = ROO_MCP_SERVER_NAME
/** A user-added server under Roo's own name, current or pre-rename, is skipped. */
const RESERVED_NAMES = new Set([ROO_MCP_SERVER_NAME, LEGACY_MCP_SERVER_NAME])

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

export async function buildAcpMcpServers(
  input: BuildAcpMcpServersInput,
): Promise<AcpxMcpServerConfig[]> {
  const headers: Record<string, string> = {
    [ROO_TOOL_LEASE_HEADER]: input.browserToolLeaseToken,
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
      name: ROO_MCP_NAME,
      url: `http://127.0.0.1:${input.serverPort}/mcp${queryString}`,
      headers,
    },
  ]

  const usedNames = new Set([nameAsAgentsReadIt(ROO_MCP_NAME)])
  const custom = (browserContext?.customMcpServers ?? []).filter(
    (server) => !RESERVED_NAMES.has(server.name.trim().toLowerCase()),
  )
  const transports = await Promise.all(
    custom.map((server) => detectMcpTransport(server.url)),
  )
  for (const [index, server] of custom.entries()) {
    servers.push({
      type: transports[index] === 'sse' ? 'sse' : 'http',
      name: takeUniqueName(nameCodexAccepts(server.name), usedNames),
      url: server.url,
      headers: {},
    })
  }

  return servers
}

/**
 * Codex leaves out an app whose name has other characters than these, without
 * an error, so "Café (work)" becomes "Cafe_work". Whitespace is fine: Codex's
 * adapter replaces it.
 */
function nameCodexAccepts(name: string): string {
  if (/^[\w\s:@/.-]+$/.test(name)) return name
  const accepted = name
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[^\w:@/.-]+/g, '_')
    .replace(/^_+|_+$/g, '')
  return accepted || 'app'
}

/** Codex turns whitespace in a name into "_", Claude Code other characters too. */
function nameAsAgentsReadIt(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_')
}

/**
 * The name, numbered if an earlier app already has it. Two apps may share a
 * name in Roo, but Codex refuses to start a session with a repeated one.
 */
function takeUniqueName(name: string, used: Set<string>): string {
  let unique = name
  for (let n = 2; used.has(nameAsAgentsReadIt(unique)); n++) {
    unique = `${name}-${n}`
  }
  used.add(nameAsAgentsReadIt(unique))
  return unique
}
