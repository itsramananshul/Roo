/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { BrowserSession } from '@roo/browser-core/core/session'
import { tabOwnershipOf } from '@roo/browser-core/core/tab-ownership'
import { createBrowserMcpServer } from '@roo/browser-mcp/mcp-server'
import type { BrowserOutputFileAccess } from '@roo/browser-mcp/output-file'
import { BROWSER_TOOLS } from '@roo/browser-mcp/registry'
import type {
  ToolContext,
  ToolDefinition,
} from '@roo/browser-mcp/tools/framework'
import { tabs } from '@roo/browser-mcp/tools/tabs'
import type { ChatAccessMode } from '@roo/shared/schemas/agent'
import type { BrowserContext } from '@roo/shared/schemas/browser-context'
import { z } from 'zod/v4'
import { logger } from '../../../lib/logger'
import { PageAccess } from '../../../lib/page-access/page-access'
import { shouldLogToolRegistration } from '../../../tools/registration-log-sampling'
import type {
  ActiveConversationRun,
  ConversationRuns,
} from '../conversation-runs'
import type { KlavisService } from '../klavis'
import type { ServerActivity } from '../server-activity'
import { dispatchBrowserTool } from './browser-tool-dispatch'
import { ConversationTabGroups } from './conversation-tab-groups'
import { MCP_INSTRUCTIONS } from './mcp-prompt'
import { buildServerTools } from './server-tools'
import { conversationCaller, conversationIdOfOwner } from './tab-caller'

export { ROO_TOOL_LEASE_HEADER } from '../../../lib/browser-tool-lease'

export interface BrowserMcpModuleDeps {
  version: string
  browserSession: BrowserSession
  conversationRuns: Pick<ConversationRuns, 'activeRun'>
  klavis?: KlavisService
  activity?: ServerActivity
  tabGroups?: Pick<ConversationTabGroups, 'addCreatedPages'>
}

export interface BrowserToolLeaseInput {
  conversationId: string
  readOnly: boolean
  outputFileAccess: BrowserOutputFileAccess
  browserContext?: BrowserContext
  source?: string
  /** ACP leases only: gates mode-dependent server tools such as mac_apps. */
  accessMode?: ChatAccessMode
  /** ACP leases only: the user's latest message, for destructive consent. */
  userRequest?: string
  /**
   * The conversation's access mode for opening pages: outside Full access,
   * Roo's own pages and local files need the user's yes (lib/page-access).
   * Set for native and ACP leases alike; unset means Full access. Separate
   * from `accessMode`, which decides the tools an ACP lease is offered.
   */
  pageAccessMode?: ChatAccessMode
  /** The folder the user chose for the agent; its files need no yes. */
  workspaceDir?: string
}

/** Per-turn facts an ACP lease carries for the server tools. */
export interface BrowserToolLeaseTurn {
  accessMode?: ChatAccessMode
  userRequest?: string
  workspaceDir?: string
}

/**
 * Durable capability for one conversation. Run authority is deliberately not
 * stored here; each MCP call resolves and pins the canonical active run.
 */
export interface BrowserToolLease {
  readonly token: string
  updateBrowserContext(browserContext: BrowserContext | undefined): void
  /**
   * Refreshes the access mode and, when given, the user's latest request.
   * Optional so lightweight lease doubles in tests need not implement it.
   */
  updateTurn?(turn: BrowserToolLeaseTurn): void
  revoke(): void
}

export interface CreateBrowserMcpServerInput {
  leaseToken?: string
  requestedReadOnly?: boolean
  includeStructuredContent?: boolean
  /** The client's per-call ceiling minus a margin (lib/mcp-call-budget.ts). */
  toolCallBudgetMs?: number
}

interface LeaseRecord extends BrowserToolLeaseInput {
  token: string
}

const readOnlyTabs: ToolDefinition = {
  ...tabs,
  description:
    "Inspect browser tabs. `list` returns every open page and `active` returns your current page (the tab your task started on, else the page you used last, else the browser's front page). Read-only mode cannot open or close tabs.",
  input: z
    .object({ action: z.enum(['list', 'active']).default('list') })
    .strict(),
  annotations: {
    ...tabs.annotations,
    readOnlyHint: true,
    destructiveHint: false,
  },
}

const READ_ONLY_BROWSER_TOOLS: readonly ToolDefinition[] = [
  readOnlyTabs,
  ...BROWSER_TOOLS.filter(
    (tool) => tool.name !== 'tabs' && tool.annotations?.readOnlyHint,
  ),
]

export class InvalidBrowserToolLeaseError extends Error {
  constructor() {
    super('Invalid or expired Roo tool lease')
    this.name = 'InvalidBrowserToolLeaseError'
  }
}

/**
 * Deep server module behind `/mcp`: it owns leases, catalogue policy, ordered
 * dispatch, output grants, panel effects, and tab grouping. HTTP remains a thin
 * protocol adapter and both native and ACP agents use this one production path.
 */
export class BrowserMcpModule {
  private readonly leases = new Map<string, LeaseRecord>()
  private readonly tabGroups: Pick<ConversationTabGroups, 'addCreatedPages'>
  /**
   * What each conversation's user has allowed or attached. Keyed by its
   * output grants, which outlive a lease rebuilt mid-conversation.
   */
  private readonly pageAccess = new WeakMap<
    BrowserOutputFileAccess,
    PageAccess
  >()

  constructor(private readonly deps: BrowserMcpModuleDeps) {
    this.tabGroups =
      deps.tabGroups ?? new ConversationTabGroups(deps.browserSession)
    // A conversation keeps its tabs across turns, but only blocks other
    // agents while one of its runs is live (tab-ownership.ts).
    tabOwnershipOf(deps.browserSession).setLivenessProbe((ownerId) => {
      const conversationId = conversationIdOfOwner(ownerId)
      return conversationId === undefined
        ? undefined
        : Boolean(deps.conversationRuns.activeRun(conversationId))
    })
  }

  createLease(input: BrowserToolLeaseInput): BrowserToolLease {
    const record: LeaseRecord = { ...input, token: crypto.randomUUID() }
    this.leases.set(record.token, record)
    return {
      token: record.token,
      updateBrowserContext: (browserContext) => {
        if (this.leases.get(record.token) === record) {
          record.browserContext = browserContext
        }
      },
      updateTurn: (turn) => {
        if (this.leases.get(record.token) !== record) return
        record.accessMode = turn.accessMode
        record.pageAccessMode = turn.accessMode
        record.workspaceDir = turn.workspaceDir
        if (turn.userRequest !== undefined) {
          record.userRequest = turn.userRequest
        }
      },
      // Revocation prevents new transports from recovering this capability.
      // Existing request-scoped servers keep their captured scope; the active
      // conversation guard remains their execution authority.
      revoke: () => {
        if (this.leases.get(record.token) === record) {
          this.leases.delete(record.token)
        }
      },
    }
  }

  /** Validates transport admission; tool dispatch never rechecks this token. */
  validateLeaseToken(token: string): void {
    if (!this.leases.has(token)) throw new InvalidBrowserToolLeaseError()
  }

  createMcpServer(input: CreateBrowserMcpServerInput = {}) {
    const lease = input.leaseToken
      ? this.leases.get(input.leaseToken)
      : undefined
    if (input.leaseToken && !lease) throw new InvalidBrowserToolLeaseError()

    // The query may further restrict a caller but can never weaken a lease.
    const readOnly = Boolean(lease?.readOnly || input.requestedReadOnly)
    const source = lease?.source ?? 'mcp'
    const tools = [
      ...(readOnly ? READ_ONLY_BROWSER_TOOLS : BROWSER_TOOLS),
      ...buildServerTools(
        {
          conversationId: lease?.conversationId,
          getBrowserContext: () => lease?.browserContext,
          toolCallBudgetMs: input.toolCallBudgetMs,
          getAccessMode: () => lease?.accessMode,
          getUserRequest: () => lease?.userRequest,
        },
        readOnly,
      ),
    ]
    const selectedServerNames = lease?.browserContext?.enabledMcpServers ?? []

    const server = createBrowserMcpServer({
      name: 'roo_mcp',
      title: 'Roo MCP server',
      version: this.deps.version,
      browserSession: this.deps.browserSession,
      defaultWindowId: lease?.browserContext?.windowId,
      // Long browser tools (crawl, wait, downloads) hand back before it.
      callBudgetMs: input.toolCallBudgetMs,
      instructions: MCP_INSTRUCTIONS,
      registration: {
        tools,
        includeStructuredContent: input.includeStructuredContent ?? false,
        sessionIdentity: !lease,
        executor: (tool, args, context) =>
          this.execute(lease, readOnly, source, tool, args, context),
        logger,
        onToolExecutionStart: () => this.deps.activity?.beginMcpToolExecution(),
        onToolExecutionEnd: () => this.deps.activity?.endMcpToolExecution(),
        shouldLogToolRegistration,
        source,
      },
    })

    this.deps.klavis?.registerMcpTools(
      server,
      { selectedServerNames },
      {
        // Managed connectors bypass the browser executor, so repeat the two
        // endpoint-wide guards at that protocol seam.
        authorizeCall: () => {
          if (
            lease &&
            !this.deps.conversationRuns.activeRun(lease.conversationId)
          ) {
            return 'MCP tools require an active conversation run.'
          }
          if (readOnly) {
            return 'Managed connector tools are unavailable in read-only mode.'
          }
          return undefined
        },
      },
    )
    return server
  }

  private async execute(
    lease: LeaseRecord | undefined,
    readOnly: boolean,
    source: string,
    tool: ToolDefinition,
    args: Record<string, unknown>,
    context: ToolContext,
  ) {
    // Resolve once and carry this exact handle through execution. If another
    // turn starts before effects run, its record-identity check rejects them.
    const run = lease
      ? this.deps.conversationRuns.activeRun(lease.conversationId)
      : undefined
    const leasedContext: ToolContext = lease
      ? {
          ...context,
          caller: conversationCaller({
            session: this.deps.browserSession,
            conversationId: lease.conversationId,
            label: run?.tabGroup?.title,
            browserContext: lease.browserContext,
          }),
          ...(run && { attended: run.panelsVisible }),
          ...(run && { pageGate: this.pageGate(lease, run) }),
        }
      : context
    return await dispatchBrowserTool({
      tool,
      args,
      context: leasedContext,
      lease,
      run,
      readOnly,
      source,
      tabGroups: this.tabGroups,
    })
  }

  /** Asks before Roo's own pages and local files, except in Full access. */
  private pageGate(lease: LeaseRecord, run: ActiveConversationRun) {
    if ((lease.pageAccessMode ?? 'full') === 'full') return undefined
    let access = this.pageAccess.get(lease.outputFileAccess)
    if (!access) {
      access = new PageAccess()
      this.pageAccess.set(lease.outputFileAccess, access)
    }
    return access.gate({
      conversationId: lease.conversationId,
      runId: run.runId,
      workspaceDir: lease.workspaceDir,
      attachedUrls: (lease.browserContext?.selectedTabs ?? []).flatMap((tab) =>
        tab.url ? [tab.url] : [],
      ),
      signal: run.signal,
    })
  }
}
