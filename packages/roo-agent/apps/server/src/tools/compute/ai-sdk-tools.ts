/**
 * Native-agent (AI SDK) adapter for the compute tools.
 *
 * The native loop also receives the /mcp versions; this set is spread after
 * them in ai-sdk-agent.ts and wins on name collisions, because only here is
 * the conversation's access mode known (Full access lifts the read limit) and
 * because direct execution has no MCP call budget, so a long python cell
 * simply runs until it finishes or the user presses Stop.
 */

import type { ChatAccessMode } from '@roo/shared/schemas/agent'
import { type Tool, type ToolSet, tool } from 'ai'
import { runFilesystemTool, toModelOutput } from '../filesystem/utils'
import { type CodeApproval, codeApproval } from './code-approval'
import { COMPUTE_TOOLS } from './tools'

export interface ComputeToolSetOptions {
  conversationId: string
  accessMode?: ChatAccessMode
  isScheduledTask?: boolean
}

export function buildComputeToolSet(
  options: ComputeToolSetOptions,
  approval: CodeApproval = codeApproval,
): ToolSet {
  const fullAccess = options.accessMode === 'full'
  const tools: Record<string, Tool> = {}
  for (const spec of COMPUTE_TOOLS) {
    tools[spec.name] = tool({
      description: spec.description,
      inputSchema: spec.input,
      // The AI SDK aborts this signal when the user stops the run.
      execute: (args, { abortSignal }) =>
        runFilesystemTool(spec.name, () =>
          approval.run(
            {
              tool: spec.name,
              args,
              accessMode: options.accessMode,
              attended: !options.isScheduledTask,
            },
            {
              conversationId: options.conversationId,
              fullAccess,
              signal: abortSignal,
            },
            (ctx) => spec.run(args, ctx),
          ),
        ),
      toModelOutput,
    })
  }
  return tools
}
