/**
 * Native-agent (AI SDK) adapter for the sandbox tools.
 *
 * The native loop also receives the /mcp versions of these tools; this set is
 * spread after them in ai-sdk-agent.ts and wins on name collisions. It exists
 * because only here is the conversation's access mode known (needed to offer
 * sandbox_exec and to lift the workspace limits in full-access mode), and because
 * direct execution is not subject to the /mcp per-call dispatch deadline.
 */

import type { ChatAccessMode } from '@browseros/shared/schemas/agent'
import { type Tool, type ToolSet, tool } from 'ai'
import { executeWithMetrics, toModelOutput } from '../filesystem/utils'
import { sandboxConfinementSupported } from './exec'
import {
  runSandboxExec,
  runSandboxList,
  runSandboxRead,
  runSandboxWrite,
  SANDBOX_DESCRIPTIONS,
  sandboxExecDescription,
  sandboxExecInput,
  sandboxListInput,
  sandboxReadInput,
  sandboxWriteInput,
} from './operations'

export interface SandboxToolSetOptions {
  conversationId: string
  accessMode?: ChatAccessMode
  /** Test seam; defaults to the host platform's support. */
  confinementSupported?: boolean
}

/**
 * Which sandbox tools a conversation gets. sandbox_exec is a shell: even under
 * macOS confinement it can read any file the user can and reach the network,
 * so it is offered only when the user chose full access, the same rule as
 * filesystem_bash.
 */
export function sandboxToolNames(options: SandboxToolSetOptions): string[] {
  const exec = options.accessMode === 'full'
  return [
    'sandbox_write',
    'sandbox_read',
    'sandbox_list',
    ...(exec ? ['sandbox_exec'] : []),
  ]
}

export function buildSandboxToolSet(options: SandboxToolSetOptions): ToolSet {
  const { conversationId } = options
  const access = { fullAccess: options.accessMode === 'full' }
  const confined =
    !access.fullAccess &&
    (options.confinementSupported ?? sandboxConfinementSupported())
  const all: Record<string, Tool> = {
    sandbox_write: tool({
      description: SANDBOX_DESCRIPTIONS.write,
      inputSchema: sandboxWriteInput,
      execute: (args) =>
        executeWithMetrics('sandbox_write', () =>
          runSandboxWrite(conversationId, args, access),
        ),
      toModelOutput,
    }),
    sandbox_read: tool({
      description: SANDBOX_DESCRIPTIONS.read,
      inputSchema: sandboxReadInput,
      execute: (args) =>
        executeWithMetrics('sandbox_read', () =>
          runSandboxRead(conversationId, args, access),
        ),
      toModelOutput,
    }),
    sandbox_list: tool({
      description: SANDBOX_DESCRIPTIONS.list,
      inputSchema: sandboxListInput,
      execute: (args) =>
        executeWithMetrics('sandbox_list', () =>
          runSandboxList(conversationId, args, access),
        ),
      toModelOutput,
    }),
    sandbox_exec: tool({
      description: sandboxExecDescription(confined, access),
      inputSchema: sandboxExecInput,
      // The AI SDK aborts this signal when the user stops the run.
      execute: (args, { abortSignal }) =>
        executeWithMetrics('sandbox_exec', () =>
          runSandboxExec(conversationId, args, abortSignal, access),
        ),
      toModelOutput,
    }),
  }
  return Object.fromEntries(
    sandboxToolNames(options).map((name) => [name, all[name]]),
  )
}
