/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Server-owned agent tools.
 *
 * Browser tools live in `@roo/browser-mcp` and know nothing about the
 * server's database. Tools that need server state (playbooks, page watches,
 * memory) are declared here as factories over the calling conversation, and
 * BrowserMcpModule appends them to the same `/mcp` catalogue, so native model
 * agents and ACP CLI agents (Claude Code, Codex, OpenCode) get them alike.
 *
 * To add one: write a factory returning a `ToolDefinition` (see
 * `@roo/browser-mcp/tools/framework`) and add it to
 * SERVER_TOOL_FACTORIES. Mark it `readOnlyHint: true` only if it changes
 * nothing; read-only catalogues (external MCP clients that request
 * `read_only`) keep only those.
 */

import type { ToolDefinition } from '@roo/browser-mcp/tools/framework'
import type { ChatAccessMode } from '@roo/shared/schemas/agent'
import type { BrowserContext } from '@roo/shared/schemas/browser-context'
import {
  createAskUserToolFactory,
  createAskUserWaitToolFactory,
} from '../../../lib/ask-user/ask-user-tool'
import { createRecallToolFactory } from '../../../lib/browsing-memory/recall-tool'
import { PLAYBOOK_TOOL_FACTORIES } from '../../../lib/playbooks/playbook-tools'
import { createSiteApiToolsFactory } from '../../../lib/site-api/site-api-tool'
import { createStorageStateToolFactory } from '../../../lib/vault/storage-state-tool'
import { createTotpToolFactory } from '../../../lib/vault/totp-tool'
import { createWatchPageToolFactory } from '../../../lib/watches/watch-page-tool'
import { computeServerToolFactories } from '../../../tools/compute/mcp-tools'
import { createMacAppsToolFactory } from '../../../tools/mac-apps/mcp-tool'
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
  /**
   * The conversation's access mode, for ACP leases (chat-service refreshes it
   * every turn). Undefined for unleased clients and the native agent's lease.
   */
  getAccessMode?: () => ChatAccessMode | undefined
  /** The user's latest message text, for tools that need their consent. */
  getUserRequest?: () => string | undefined
  /**
   * Whether the calling chat may read memory notes and site rules: false when
   * its memory switch is off or the chat is incognito. Unset means allowed.
   */
  memoryAllowed?: boolean
}

/**
 * Builds a tool for one catalogue, or returns undefined to leave it out (a
 * tool gated by the access mode or the platform).
 */
export type ServerToolFactory = (
  scope: ServerToolScope,
) => ToolDefinition | undefined

export const SERVER_TOOL_FACTORIES: ServerToolFactory[] = [
  createWatchPageToolFactory(),
  // playbook_list, playbook_run, playbook_save, site_notes, playbook_replay
  ...PLAYBOOK_TOOL_FACTORIES,
  // sandbox_write, sandbox_read, sandbox_list, sandbox_exec (macOS only)
  ...sandboxServerToolFactories(),
  // Opt-in browsing memory search ("that article I read last week")
  createRecallToolFactory(),
  // Pause the run for a question, approval or tab takeover
  createAskUserToolFactory(),
  // Keep waiting on a question ask_user handed back before the client's limit
  createAskUserWaitToolFactory(),
  // Native macOS apps for ACP agents; Full access on macOS only
  createMacAppsToolFactory(),
  // python, code_check, math, plot, cite (tools/compute; every mode, confined on macOS)
  ...computeServerToolFactories(),
  // Save/restore a site's cookies and storage, encrypted (lib/vault)
  createStorageStateToolFactory(),
  // Opt-in: type a saved two-factor code without showing it (lib/vault)
  createTotpToolFactory(),
]

/** Factories that contribute several tools, e.g. one per saved site API adapter. */
export const SERVER_TOOL_SET_FACTORIES: ((
  scope: ServerToolScope,
) => ToolDefinition[])[] = [
  // site_api plus one api_<site>_<name> tool per saved adapter
  createSiteApiToolsFactory(),
]

export function buildServerTools(
  scope: ServerToolScope,
  readOnly: boolean,
): ToolDefinition[] {
  const tools = [
    ...SERVER_TOOL_FACTORIES.map((factory) => factory(scope)),
    ...SERVER_TOOL_SET_FACTORIES.flatMap((factory) => factory(scope)),
  ].filter((tool): tool is ToolDefinition => tool !== undefined)
  return readOnly
    ? tools.filter((tool) => tool.annotations?.readOnlyHint === true)
    : tools
}
