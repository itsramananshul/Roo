/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * `/mcp?call_budget_ms=N`: the caller's MCP client abandons a tool call after
 * roughly N ms (plus a margin), so a tool that waits on the human returns a
 * "still waiting" result before then and the agent keeps waiting with a
 * follow-up call. Absent means the client waits as long as the tool takes.
 * See lib/agents/acp/mcp-tool-timeouts.ts for the per-CLI values.
 *
 * A caller can only shorten its own waits with this, so it needs no lease.
 */
export const MCP_CALL_BUDGET_QUERY_PARAM = 'call_budget_ms'

/** Parses the query value; anything but a positive integer means unbounded. */
export function parseMcpCallBudgetMs(
  value: string | null | undefined,
): number | undefined {
  if (!value || !/^\d+$/.test(value)) return undefined
  const ms = Number(value)
  return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined
}
