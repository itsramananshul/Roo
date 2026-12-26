/**
 * /mcp adapter for the compute tools (python, code_check, math, plot, cite),
 * registered as server-tool factories so ACP CLI agents get them alongside
 * the native agent.
 *
 * The scope supplies the conversation (which selects the workspace), the
 * access mode for ACP leases (Full access lifts only the read limit), the
 * request's AbortSignal (Stop) and the client's call budget, before which a
 * long python cell hands back with a "wait" continuation. Unleased MCP
 * clients have no conversation; their workspace tools run in one stable
 * workspace of their own (MCP_CLIENT_WORKSPACE_ID), with the same
 * confinement and network policy as a conversation's. Where code is not
 * confined, conversations outside Full access ask the user first
 * (code-approval.ts).
 */

import {
  defineTool,
  type ToolDefinition,
  type ToolResult,
} from '@roo/browser-mcp/tools/framework'
import type {
  ServerToolFactory,
  ServerToolScope,
} from '../../api/services/mcp/server-tools'
import { type CodeApproval, codeApproval } from './code-approval'
import type { ComputeToolResult } from './result'
import { COMPUTE_TOOLS, type ComputeToolSpec } from './tools'

export function toMcpResult(output: ComputeToolResult): ToolResult {
  return {
    content: [
      { type: 'text', text: output.text },
      ...(output.images ?? []).map((image) => ({
        type: 'image' as const,
        data: image.data,
        mimeType: image.mimeType,
      })),
    ],
    ...(output.isError && { isError: true }),
  }
}

/**
 * The workspace (and Python session) of MCP clients that connect without a
 * conversation lease. Conversation ids are UUIDs, so it cannot collide with
 * one, and it stays the same across connections and restarts.
 */
export const MCP_CLIENT_WORKSPACE_ID = 'mcp-client'

function factoryFor(
  spec: ComputeToolSpec,
  approval: CodeApproval,
): ServerToolFactory {
  return (scope: ServerToolScope): ToolDefinition | undefined => {
    const conversationId = spec.needsWorkspace
      ? (scope.conversationId ?? MCP_CLIENT_WORKSPACE_ID)
      : scope.conversationId
    return defineTool({
      name: spec.name,
      description: spec.description,
      input: spec.input,
      annotations: {
        title: spec.title,
        readOnlyHint: spec.readOnly,
        destructiveHint: false,
        openWorldHint: spec.openWorld,
      },
      handler: async (args, ctx) => {
        // Read lazily: chat-service refreshes the lease's mode every turn.
        const accessMode = scope.getAccessMode?.()
        return toMcpResult(
          await approval.run(
            { tool: spec.name, args, accessMode, attended: ctx.attended },
            {
              conversationId,
              fullAccess: accessMode === 'full',
              signal: ctx.signal,
              callBudgetMs: ctx.callBudgetMs,
            },
            (approved) => spec.run(args, approved),
          ),
        )
      },
    })
  }
}

export function computeServerToolFactories(
  approval: CodeApproval = codeApproval,
): ServerToolFactory[] {
  return COMPUTE_TOOLS.map((spec) => factoryFor(spec, approval))
}
