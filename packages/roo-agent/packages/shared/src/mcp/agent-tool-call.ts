/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

export interface AgentToolCall {
  name: string
  input: Record<string, unknown>
}

/** How Claude Code and Codex title a call to a tool of Roo's MCP server. */
const ROO_TOOL_TITLE = /^roo: ([\w-]+)$/

/**
 * A chat step names a coding agent's tool by the title the agent shows for it,
 * "roo: act" for Roo's own `act`. Returns the call under the tool's real name,
 * with the arguments Codex wraps as `{server, tool, arguments}` taken out. Any
 * other call is returned as it is.
 */
export function unwrapRooToolCall(
  name: string,
  input: Record<string, unknown>,
): AgentToolCall {
  const tool = ROO_TOOL_TITLE.exec(name)?.[1]
  if (!tool) return { name, input }
  if (input.server !== 'roo' || input.tool !== tool) {
    return { name: tool, input }
  }
  const args = input.arguments
  return {
    name: tool,
    input:
      args && typeof args === 'object' && !Array.isArray(args)
        ? (args as Record<string, unknown>)
        : {},
  }
}
