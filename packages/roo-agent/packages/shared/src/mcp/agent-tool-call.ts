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

/** The gateway tool small-context models call to run another tool by name. */
const TOOL_RUN = 'tool_run'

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

/**
 * A small-context model runs a tool it was not given directly through
 * `tool_run` as `{ name, input }`. Returns the inner call so the panel sees
 * the tool that actually ran; any other call is returned as it is.
 */
export function unwrapToolRunCall(
  name: string,
  input: unknown,
): { name: string; input: unknown } {
  if (name !== TOOL_RUN) return { name, input }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { name, input }
  }
  const call = input as Record<string, unknown>
  if (typeof call.name !== 'string' || !call.name) return { name, input }
  const args = call.input
  return {
    name: call.name,
    input: args && typeof args === 'object' && !Array.isArray(args) ? args : {},
  }
}
