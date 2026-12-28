/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { BrowserSession } from '@roo/browser-core/core/session'
import {
  IDLE_CLAIM_EXPIRY_MS,
  tabOwnershipOf,
} from '@roo/browser-core/core/tab-ownership'
import { createBrowserMcpServer } from '@roo/browser-mcp/mcp-server'
import type { BrowserOutputFileAccess } from '@roo/browser-mcp/output-file'
import { BROWSER_TOOLS } from '@roo/browser-mcp/registry'
import { forgetTabWaits } from '@roo/browser-mcp/tools/busy-tab'
import { forgetUserAsked } from '@roo/browser-mcp/tools/challenge-handoff'
import { downloadsOf } from '@roo/browser-mcp/tools/downloads-tracker'
import type {
  ToolContext,
  ToolDefinition,
} from '@roo/browser-mcp/tools/framework'
import { forgetKeptPages } from '@roo/browser-mcp/tools/leave-dialog'
import { giveTabs } from '@roo/browser-mcp/tools/own-file'
import { hasHiddenWindow } from '@roo/browser-mcp/tools/private-tabs'
import { endPageWork } from '@roo/browser-mcp/tools/run-end'
import { forgetSignedInTabs } from '@roo/browser-mcp/tools/signed-in-tab'
import {
  adoptSitePermissions,
  clearSitePermissions,
} from '@roo/browser-mcp/tools/site-permissions'
import { releaseTabsLive } from '@roo/browser-mcp/tools/tab-guard'
import { tabs } from '@roo/browser-mcp/tools/tabs'
import type { ChatAccessMode } from '@roo/shared/schemas/agent'
import type { BrowserContext } from '@roo/shared/schemas/browser-context'
import { z } from 'zod/v4'
import { UNKNOWN_CLIENT_CALL_BUDGET_MS } from '../../../lib/agents/acp/mcp-tool-timeouts'
import {
  type AskUserBroker,
  askUserBroker,
} from '../../../lib/ask-user/ask-user-broker'
import { logger } from '../../../lib/logger'
import { PageAccess } from '../../../lib/page-access/page-access'
import {
  type DownloadRun,
  type EndedRun,
  RiskyDownloads,
} from '../../../lib/risky-downloads/risky-downloads'
import { usersDownloadFolder } from '../../../lib/users-download-folder'
import { shouldLogToolRegistration } from '../../../tools/registration-log-sampling'
import type {
  ActiveConversationRun,
  ConversationRuns,
} from '../conversation-runs'
import type { KlavisService } from '../klavis'
import type { ServerActivity } from '../server-activity'
import { dispatchBrowserTool } from './browser-tool-dispatch'
import { ConversationTabGroups } from './conversation-tab-groups'
import { mcpInstructionsFor } from './mcp-prompt'
import { buildServerTools } from './server-tools'
import {
  conversationCaller,
  conversationIdOfOwner,
  conversationOwnerId,
  grantedTabIds,
} from './tab-caller'

export { ROO_TOOL_LEASE_HEADER } from '../../../lib/browser-tool-lease'

export interface BrowserMcpModuleDeps {
  version: string
  browserSession: BrowserSession
  conversationRuns: Pick<ConversationRuns, 'activeRun'> &
    Partial<Pick<ConversationRuns, 'onRunEnded'>>
  klavis?: KlavisService
  activity?: ServerActivity
  tabGroups?: Pick<ConversationTabGroups, 'addCreatedPages'>
  /** The server's folder inside the browser's data folder. */
  executionDir?: string
  /** Knows which questions are open. Defaults to the process-wide broker. */
  askUser?: Pick<AskUserBroker, 'list'>
  /** Test seam for the budget used by unleased clients without one. */
  defaultCallBudgetMs?: number
  /** Test seam: how long an outside client may be silent before it is gone. */
  clientIdleMs?: number
}

export interface BrowserToolLeaseInput {
  conversationId: string
  readOnly: boolean
  outputFileAccess: BrowserOutputFileAccess
  browserContext?: BrowserContext
  source?: string
  /**
   * The chat's mode; an ACP lease gets a changed one through `updateTurn`.
   * Outside Full access, Roo's own pages and local files need the user's yes
   * (lib/page-access). Unset means Full access.
   */
  accessMode?: ChatAccessMode
  /** The folder the user chose for the agent; its files need no yes. */
  workspaceDir?: string
  /**
   * Whether the chat may read memory notes and site rules. False when the
   * chat's memory switch is off or the chat is incognito; unset means allowed.
   */
  memoryAllowed?: boolean
}

/** Per-turn facts an ACP lease carries for the server tools. */
export interface BrowserToolLeaseTurn {
  accessMode?: ChatAccessMode
  workspaceDir?: string
  memoryAllowed?: boolean
}

/**
 * Durable capability for one conversation. Run authority is deliberately not
 * stored here; each MCP call resolves and pins the canonical active run.
 */
export interface BrowserToolLease {
  readonly token: string
  updateBrowserContext(browserContext: BrowserContext | undefined): void
  /**
   * Refreshes the access mode and, when given, the folder the user chose
   * (`undefined` when there is none any more).
   * Optional so lightweight lease doubles in tests need not implement it.
   */
  updateTurn?(turn: BrowserToolLeaseTurn): void
  /**
   * The agent holding this lease is free for the turn `signal` belongs to.
   * Once that turn is cancelled, calls are refused until the next one begins:
   * an agent slow to obey the cancel must not go on with the old task under
   * the run of the user's next message. Optional like `updateTurn`.
   */
  beginTurn?(signal: AbortSignal): void
  /**
   * Whether a private window is open that the conversation must not see.
   * Optional like `updateTurn`.
   */
  hidesPrivateWindow?(): Promise<boolean>
  revoke(): void
}

export interface CreateBrowserMcpServerInput {
  leaseToken?: string
  requestedReadOnly?: boolean
  includeStructuredContent?: boolean
  /** The client's per-call ceiling minus a margin (lib/mcp-call-budget.ts). */
  toolCallBudgetMs?: number
  /** False for 2025-era per-request serving, which has no list-changed channel. */
  listChanged?: boolean
}

const STRICTEST_FIRST: readonly ChatAccessMode[] = ['manual', 'auto', 'full']

interface LeaseRecord extends BrowserToolLeaseInput {
  token: string
  /** When the user sent the current browser context along. */
  contextAt: number
  /** Cancels the agent's last turn; unset while no turn was announced. */
  turnSignal?: AbortSignal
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
  private readonly toolListListeners = new Set<() => void>()
  /** Leased calls running now, per conversation. */
  private readonly openCalls = new Map<string, number>()
  /** Outside clients that made a call lately; they never say goodbye. */
  private readonly clients = new Map<
    string,
    { calls: number; goneTimer?: ReturnType<typeof setTimeout> }
  >()
  /**
   * What each conversation's user has allowed or attached. Keyed by its
   * output grants, which outlive a lease rebuilt mid-conversation.
   */
  private readonly pageAccess = new WeakMap<
    BrowserOutputFileAccess,
    PageAccess
  >()
  private riskyDownloads: RiskyDownloads | undefined

  constructor(private readonly deps: BrowserMcpModuleDeps) {
    this.tabGroups =
      deps.tabGroups ?? new ConversationTabGroups(deps.browserSession)
    // A conversation keeps its tabs across turns, but only blocks other
    // agents while one of its runs is live (tab-ownership.ts).
    tabOwnershipOf(deps.browserSession).setLivenessProbe((ownerId) => {
      const conversationId = conversationIdOfOwner(ownerId)
      if (conversationId === undefined) return undefined
      const run = deps.conversationRuns.activeRun(conversationId)
      if (!run) return false
      const isAsking = () =>
        (deps.askUser ?? askUserBroker).list(conversationId).length > 0
      return {
        startedAt: run.startedAt,
        isBusy: () =>
          this.openCalls.has(conversationId) ||
          run.hasOpenToolCall() ||
          isAsking(),
        isAsking,
      }
    })
    deps.conversationRuns.onRunEnded?.((conversationId, tabIds) => {
      const ownerId = conversationOwnerId(conversationId)
      tabOwnershipOf(deps.browserSession).clearCloseGrants(ownerId)
      forgetUserAsked(deps.browserSession, ownerId)
      forgetSignedInTabs(deps.browserSession, ownerId)
      forgetTabWaits(deps.browserSession, ownerId)
      forgetKeptPages(deps.browserSession, ownerId)
      void clearSitePermissions(deps.browserSession, ownerId).catch(() => {})
      void this.releaseTabs(conversationId, tabIds)
    })
    deps.klavis?.onToolsChanged?.(() => this.notifyToolListChanged())
  }

  /** Registers for changes to the MCP tool catalogue (list-changed notifications). */
  onToolListChanged(listener: () => void): () => void {
    this.toolListListeners.add(listener)
    return () => {
      this.toolListListeners.delete(listener)
    }
  }

  /** Tells listeners the MCP tool catalogue changed. */
  notifyToolListChanged(): void {
    for (const listener of this.toolListListeners) {
      try {
        listener()
      } catch {}
    }
  }

  createLease(input: BrowserToolLeaseInput): BrowserToolLease {
    const record: LeaseRecord = {
      ...input,
      token: crypto.randomUUID(),
      contextAt: Date.now(),
    }
    this.leases.set(record.token, record)
    return {
      token: record.token,
      updateBrowserContext: (browserContext) => {
        if (this.leases.get(record.token) !== record) return
        record.browserContext = browserContext
        record.contextAt = Date.now()
        for (const tabId of grantedTabIds(
          this.deps.browserSession,
          browserContext,
        )) {
          tabOwnershipOf(this.deps.browserSession).renewGrant(
            tabId,
            conversationOwnerId(record.conversationId),
          )
        }
      },
      updateTurn: (turn) => {
        if (this.leases.get(record.token) !== record) return
        if ('accessMode' in turn) this.applyAccessMode(record, turn.accessMode)
        // A change of the mode alone, mid-run, says nothing about the folder.
        if ('workspaceDir' in turn) record.workspaceDir = turn.workspaceDir
        if (turn.memoryAllowed !== undefined) {
          record.memoryAllowed = turn.memoryAllowed
        }
      },
      beginTurn: (signal) => {
        record.turnSignal = signal
      },
      hidesPrivateWindow: () =>
        hasHiddenWindow({
          session: this.deps.browserSession,
          defaultWindowId: record.browserContext?.windowId,
          caller: conversationCaller({
            session: this.deps.browserSession,
            conversationId: record.conversationId,
            browserContext: record.browserContext,
          }),
        }),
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

  /**
   * The mode can change while a run is going. It holds for the pages of the
   * step under way too: Full access answers a question that step waits on.
   */
  private applyAccessMode(
    lease: LeaseRecord,
    accessMode: ChatAccessMode | undefined,
  ): void {
    lease.accessMode = accessMode
    if ((accessMode ?? 'full') !== 'full') {
      tabOwnershipOf(this.deps.browserSession).endFullAccess(
        conversationOwnerId(lease.conversationId),
      )
    }
    this.pageAccess
      .get(lease.outputFileAccess)
      ?.setFullAccess((accessMode ?? 'full') === 'full')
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
    const toolCallBudgetMs =
      input.toolCallBudgetMs ??
      (lease
        ? undefined
        : (this.deps.defaultCallBudgetMs ?? UNKNOWN_CLIENT_CALL_BUDGET_MS))
    // A chat without a stored mode has Full access; an outside client has none.
    const fullAccess =
      lease !== undefined && (lease.accessMode ?? 'full') === 'full'
    const tools = [
      ...(readOnly ? READ_ONLY_BROWSER_TOOLS : BROWSER_TOOLS),
      ...buildServerTools(
        {
          conversationId: lease?.conversationId,
          getBrowserContext: () => lease?.browserContext,
          toolCallBudgetMs,
          // Roo's own agent has mode-dependent tools such as mac_apps already.
          getAccessMode: () =>
            lease?.source === 'acp' ? lease.accessMode : undefined,
          // Read lazily: the lease can change its memory permission mid-session.
          get memoryAllowed() {
            return lease?.memoryAllowed !== false
          },
        },
        readOnly,
      ),
    ].map((tool) =>
      fullAccess && tool.fullAccessDescription
        ? { ...tool, description: tool.fullAccessDescription }
        : tool,
    )
    const selectedServerNames = lease?.browserContext?.enabledMcpServers ?? []

    const server = createBrowserMcpServer({
      name: 'roo_mcp',
      title: 'Roo MCP server',
      version: this.deps.version,
      browserSession: this.deps.browserSession,
      defaultWindowId: lease?.browserContext?.windowId,
      // Long browser tools (crawl, wait, downloads) hand back before it.
      callBudgetMs: toolCallBudgetMs,
      instructions: mcpInstructionsFor(fullAccess),
      ...(input.listChanged !== undefined && {
        listChanged: input.listChanged,
      }),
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

    if (!readOnly) {
      this.deps.klavis?.registerMcpTools(
        server,
        { selectedServerNames },
        {
          // Managed connectors bypass the browser executor, so repeat the two
          // endpoint-wide guards at that protocol seam.
          authorizeCall: () => {
            if (lease && !this.runFor(lease)) {
              return 'MCP tools require an active conversation run.'
            }
            return undefined
          },
          run: () => lease && this.runFor(lease),
        },
      )
    }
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
    const run = lease ? this.runFor(lease) : undefined
    const modeAtCall = lease?.accessMode
    const leasedContext: ToolContext = lease
      ? {
          ...context,
          caller: conversationCaller({
            session: this.deps.browserSession,
            conversationId: lease.conversationId,
            label: run?.tabGroup?.title,
            browserContext: lease.browserContext,
            grantedAt: lease.contextAt,
            fullAccess: modeAtCall === 'full',
          }),
          ...(run && { attended: run.panelsVisible }),
          ...(modeAtCall && {
            fullAccess: modeAtCall === 'full',
            stricterAccessMode: () => {
              const now = lease.accessMode ?? modeAtCall
              return STRICTEST_FIRST.indexOf(now) <
                STRICTEST_FIRST.indexOf(modeAtCall)
                ? now
                : undefined
            },
          }),
          ...(run && { pageGate: this.pageGate(lease, run) }),
        }
      : context
    if (lease) {
      const { activeTab, selectedTabs = [] } = lease.browserContext ?? {}
      const tabs = activeTab ? [activeTab, ...selectedTabs] : selectedTabs
      giveTabs(
        lease.outputFileAccess,
        tabs.flatMap((tab) => tab.url ?? []),
      )
    }
    const done = lease
      ? this.countCall(lease.conversationId)
      : context.caller && this.countClientCall(context.caller.id)
    try {
      const result = await dispatchBrowserTool({
        tool,
        args,
        context: leasedContext,
        riskyDownloads: this.downloadGuard(),
        lease,
        run,
        readOnly,
        source,
        tabGroups: this.tabGroups,
      })
      if (
        tool.name === 'site_api' &&
        !result.isError &&
        (args.action === 'save' || args.action === 'delete')
      ) {
        this.notifyToolListChanged()
      }
      return result
    } finally {
      done?.()
      // A stopped run's call may have opened or used a tab after the run ended.
      if (run && !this.deps.conversationRuns.activeRun(run.conversationId)) {
        void this.releaseTabs(run.conversationId)
      }
    }
  }

  /** Ends the foreground state of the tabs a conversation's run worked in. */
  private async releaseTabs(
    conversationId: string,
    tabIds?: readonly number[],
  ): Promise<void> {
    await releaseTabsLive(
      this.deps.browserSession,
      conversationOwnerId(conversationId),
      tabIds,
      endPageWork,
    ).catch(() => {})
  }

  /** The run a call through this lease may work for, if any. */
  private runFor(lease: LeaseRecord): ActiveConversationRun | undefined {
    if (lease.turnSignal?.aborted) return undefined
    return this.deps.conversationRuns.activeRun(lease.conversationId)
  }

  private countCall(conversationId: string): () => void {
    const { openCalls } = this
    openCalls.set(conversationId, (openCalls.get(conversationId) ?? 0) + 1)
    return () => {
      const left = (openCalls.get(conversationId) ?? 1) - 1
      if (left > 0) openCalls.set(conversationId, left)
      else openCalls.delete(conversationId)
    }
  }

  /** Notes a call of an outside client, which is gone when it makes no more. */
  private countClientCall(callerId: string): () => void {
    const client = this.clients.get(callerId) ?? { calls: 0 }
    this.clients.set(callerId, client)
    client.calls++
    clearTimeout(client.goneTimer)
    return () => {
      client.calls--
      if (client.calls > 0) return
      client.goneTimer = setTimeout(
        () => this.endClient(callerId),
        this.deps.clientIdleMs ?? IDLE_CLAIM_EXPIRY_MS,
      )
      client.goneTimer.unref?.()
    }
  }

  private endClient(callerId: string): void {
    clearTimeout(this.clients.get(callerId)?.goneTimer)
    this.clients.delete(callerId)
    forgetUserAsked(this.deps.browserSession, callerId)
    forgetSignedInTabs(this.deps.browserSession, callerId)
    forgetTabWaits(this.deps.browserSession, callerId)
    forgetKeptPages(this.deps.browserSession, callerId)
    void clearSitePermissions(this.deps.browserSession, callerId).catch(
      () => {},
    )
  }

  /** An outside client closed its session, which it may never have named. */
  endClientSession(sessionId: string): void {
    const callerId = `mcp:${sessionId}`
    adoptSitePermissions(this.deps.browserSession, sessionId, callerId)
    this.endClient(callerId)
  }

  /** A run is over; its pages can still start a download for it. */
  noteRunEnded(conversationId: string, run: EndedRun): void {
    // Undefined until an agent has made a browser call.
    this.riskyDownloads?.runEnded(conversationOwnerId(conversationId), run)
  }

  /** The conversation was deleted. */
  async forgetDownloads(
    conversationId: string,
    mode: ChatAccessMode,
  ): Promise<void> {
    await this.downloadGuard()?.forget(
      conversationId,
      conversationOwnerId(conversationId),
      mode,
    )
  }

  /** Has a run that has just begun ask what a restart has cut off. */
  askAboutDownloadsAgain(conversationId: string): void {
    this.downloadGuard()?.askAgain(
      conversationId,
      conversationOwnerId(conversationId),
    )
  }

  /** Says it in chats without a live run (RiskyDownloads.tellCutOff). */
  async tellAboutCutOffDownloads(
    tell: (conversationId: string, text: string) => Promise<boolean>,
  ): Promise<void> {
    await this.downloadGuard()?.tellCutOff(tell)
  }

  /** Puts downloads of the user in place that a crash has left elsewhere. */
  async returnLeftDownloads(): Promise<void> {
    this.downloadGuard()
    await downloadsOf(this.deps.browserSession)?.returnLeftDownloads()
  }

  /** Undefined for a browser connection that reports no downloads. */
  private downloadGuard(): RiskyDownloads | undefined {
    const session = this.deps.browserSession
    const tracker = this.riskyDownloads ? undefined : downloadsOf(session)
    if (tracker) {
      session.downloadCauses.isWorking = (ownerId) =>
        typeof this.downloadRun(ownerId) === 'object'
      const { executionDir } = this.deps
      if (executionDir) {
        tracker.folderOfUser = () => usersDownloadFolder(session, executionDir)
      }
      this.riskyDownloads = new RiskyDownloads({
        session,
        tracker,
        runOf: (ownerId) => this.downloadRun(ownerId),
      })
    }
    return this.riskyDownloads
  }

  /** Who a download from a tab of `ownerId` belongs to right now. */
  private downloadRun(ownerId: string): DownloadRun | 'outside' | undefined {
    const conversationId = conversationIdOfOwner(ownerId)
    if (conversationId === undefined) return 'outside'
    const run = this.deps.conversationRuns.activeRun(conversationId)
    if (!run) return undefined
    return {
      conversationId,
      accessMode: run.accessMode ?? 'auto',
      startedAt: run.startedAt,
      isTask: !run.panelsVisible,
      saved: run.saved,
      signal: run.signal,
      tell: (markdown) => run.tellUser(markdown),
    }
  }

  /** Asks before Roo's own pages, local files, uploads and scripts, except in Full access. */
  private pageGate(lease: LeaseRecord, run: ActiveConversationRun) {
    if ((lease.accessMode ?? 'full') === 'full') return undefined
    let access = this.pageAccess.get(lease.outputFileAccess)
    if (!access) {
      access = new PageAccess()
      this.pageAccess.set(lease.outputFileAccess, access)
    }
    access.setFullAccess(false)
    return access.gate({
      conversationId: lease.conversationId,
      runId: run.runId,
      runStartedAt: run.startedAt,
      outputFiles: lease.outputFileAccess,
      workspaceDir: lease.workspaceDir,
      attachedUrls: (lease.browserContext?.selectedTabs ?? []).flatMap((tab) =>
        tab.url ? [tab.url] : [],
      ),
      signal: run.signal,
    })
  }
}
