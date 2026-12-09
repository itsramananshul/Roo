/**
 * /mcp adapter for the sandbox tools, registered as server-tool factories so
 * ACP CLI agents (Claude Code, Codex, OpenCode) get them alongside the native
 * agent. The scope carries the conversation id, which selects the workspace.
 *
 * The /mcp scope does not know the conversation's access mode, so sandbox_exec
 * is only offered here where it is actually confined (macOS). Elsewhere it
 * would be an unconfined shell, which only the native agent offers, and only
 * in full-access mode (see ai-sdk-tools.ts).
 */

import {
  defineTool,
  type ToolDefinition,
  type ToolResult,
} from '@browseros/browser-mcp/tools/framework'
import type {
  ServerToolFactory,
  ServerToolScope,
} from '../../api/services/mcp/server-tools'
import {
  runSandboxList,
  runSandboxRead,
  runSandboxWrite,
  SANDBOX_DESCRIPTIONS,
  type SandboxToolText,
  sandboxListInput,
  sandboxReadInput,
  sandboxWriteInput,
} from './operations'

function toResult(output: SandboxToolText): ToolResult {
  return {
    content: [{ type: 'text', text: output.text }],
    ...(output.isError && { isError: true }),
  }
}

const sandboxWriteTool = (scope: ServerToolScope): ToolDefinition =>
  defineTool({
    name: 'sandbox_write',
    description: SANDBOX_DESCRIPTIONS.write,
    input: sandboxWriteInput,
    annotations: { title: 'Write a sandbox file', destructiveHint: false },
    handler: async (args) =>
      toResult(await runSandboxWrite(scope.conversationId, args)),
  })

const sandboxReadTool = (scope: ServerToolScope): ToolDefinition =>
  defineTool({
    name: 'sandbox_read',
    description: SANDBOX_DESCRIPTIONS.read,
    input: sandboxReadInput,
    annotations: { title: 'Read a sandbox file', readOnlyHint: true },
    handler: async (args) =>
      toResult(await runSandboxRead(scope.conversationId, args)),
  })

const sandboxListTool = (scope: ServerToolScope): ToolDefinition =>
  defineTool({
    name: 'sandbox_list',
    description: SANDBOX_DESCRIPTIONS.list,
    input: sandboxListInput,
    annotations: { title: 'List sandbox files', readOnlyHint: true },
    handler: async (args) =>
      toResult(await runSandboxList(scope.conversationId, args)),
  })

/**
 * The /mcp catalogue carries no access mode, and CLI agents (Claude Code,
 * Codex, OpenCode) already have their own shell, so sandbox_exec is never
 * served here. Native agents get it in full-access mode (ai-sdk-tools.ts).
 */
export function sandboxServerToolFactories(): ServerToolFactory[] {
  return [sandboxWriteTool, sandboxReadTool, sandboxListTool]
}
