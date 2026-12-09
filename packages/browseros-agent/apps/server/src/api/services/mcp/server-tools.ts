/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Server-owned agent tools.
 *
 * Browser tools live in `@browseros/browser-mcp` and know nothing about the
 * server's database. Tools that need server state (playbooks, page watches,
 * memory) are declared here as factories over the calling conversation, and
 * BrowserMcpModule appends them to the same `/mcp` catalogue, so native model
 * agents and ACP CLI agents (Claude Code, Codex, OpenCode) get them alike.
 *
 * To add one: write a factory returning a `ToolDefinition` (see
 * `@browseros/browser-mcp/tools/framework`) and add it to
 * SERVER_TOOL_FACTORIES. Mark it `readOnlyHint: true` only if it changes
 * nothing; read-only catalogues (external MCP clients that request
 * `read_only`) keep only those.
 */

import type { ToolDefinition } from '@browseros/browser-mcp/tools/framework'
import type { BrowserContext } from '@browseros/shared/schemas/browser-context'
import {
  createAskUserToolFactory,
  createAskUserWaitToolFactory,
} from '../../../lib/ask-user/ask-user-tool'
import { createRecallToolFactory } from '../../../lib/browsing-memory/recall-tool'
import { PLAYBOOK_TOOL_FACTORIES } from '../../../lib/playbooks/playbook-tools'
import { createWatchPageToolFactory } from '../../../lib/watches/watch-page-tool'
import { sandboxServerToolFactories } from '../../../tools/sandbox/mcp-tools'

export interface ServerToolScope {
  /** The conversation the lease belongs to. Undefined for unleased MCP clients. */
  conversationId?: string
  /** Read lazily: the panel updates the lease's browser context during a run. */
  getBrowserContext: () => BrowserContext | undefined
  /**
   * The calling client abandons a tool call after about this long (see
   * lib/mcp-call-budget.ts). Tools that wait on the human return a "still
   * waiting" result before it. Undefined: the client waits indefinitely.
   */
  toolCallBudgetMs?: number
}

export type ServerToolFactory = (scope: ServerToolScope) => ToolDefinition

export const SERVER_TOOL_FACTORIES: ServerToolFactory[] = [
  createWatchPageToolFactory(),
  // playbook_list, playbook_run, playbook_save, site_notes
  ...PLAYBOOK_TOOL_FACTORIES,
  // sandbox_write, sandbox_read, sandbox_list, sandbox_exec (macOS only)
  ...sandboxServerToolFactories(),
  // Opt-in browsing memory search ("that article I read last week")
  createRecallToolFactory(),
  // Pause the run for a question, approval or tab takeover
  createAskUserToolFactory(),
  // Keep waiting on a question ask_user handed back before the client's limit
  createAskUserWaitToolFactory(),
]

export function buildServerTools(
  scope: ServerToolScope,
  readOnly: boolean,
): ToolDefinition[] {
  const tools = SERVER_TOOL_FACTORIES.map((factory) => factory(scope))
  return readOnly
    ? tools.filter((tool) => tool.annotations?.readOnlyHint === true)
    : tools
}
