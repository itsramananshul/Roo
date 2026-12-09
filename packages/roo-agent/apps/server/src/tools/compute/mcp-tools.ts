/**
 * /mcp adapter for the compute tools (python, code_check, math, plot, cite),
 * registered as server-tool factories so ACP CLI agents get them alongside
 * the native agent.
 *
 * The scope supplies the conversation (which selects the workspace), the
 * access mode for ACP leases (Full access lifts only the read limit), the
 * request's AbortSignal (Stop) and the client's call budget, before which a
 * long python cell hands back with a "wait" continuation. Workspace tools are
 * left out for unleased MCP clients, which have no conversation.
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

function factoryFor(spec: ComputeToolSpec): ServerToolFactory {
  return (scope: ServerToolScope): ToolDefinition | undefined => {
    if (spec.needsWorkspace && !scope.conversationId) return undefined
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
      handler: async (args, ctx) =>
        toMcpResult(
          await spec.run(args, {
            conversationId: scope.conversationId,
            // Read lazily: chat-service refreshes the lease's mode every turn.
            fullAccess: scope.getAccessMode?.() === 'full',
            signal: ctx.signal,
            callBudgetMs: ctx.callBudgetMs,
          }),
        ),
    })
  }
}

export function computeServerToolFactories(): ServerToolFactory[] {
  return COMPUTE_TOOLS.map(factoryFor)
}
