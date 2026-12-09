/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { Browser } from '@browseros/browser-core/browser'
import {
  type BrowserOutputFileAccess,
  createBrowserOutputFileAccess,
} from '@browseros/browser-mcp/output-file'
import {
  createAgentUIStream,
  createUIMessageStream,
  createUIMessageStreamResponse,
  type UIMessage,
  type UIMessageChunk,
} from 'ai'
import { AiSdkAgent } from '../../agent/ai-sdk-agent'
import { toChatErrorText } from '../../agent/chat-error'
import { formatUserMessage } from '../../agent/format-message'
import {
  activeGoal,
  clearGoal,
  finishGoal,
  GOAL_CONTINUE_MESSAGE,
  getGoal,
  goalOutcomeFromText,
  hydrateGoal,
  setGoal,
} from '../../agent/goals'
import {
  filterValidMessages,
  sanitizeMessagesForToolset,
  stripReasoningParts,
} from '../../agent/message-validation'
import type { AgentSession, SessionStore } from '../../agent/session-store'
import { insertSteerMessages } from '../../agent/steering'
import type { ResolvedAgentConfig } from '../../agent/types'
import {
  AcpAgentPreparationError,
  AcpAgentRuntime,
  AcpAgentSessionBusyError,
  type AcpAgentStreamInput,
} from '../../lib/agents/acp/acp-agent-runtime'
import type { AcpAgentStore } from '../../lib/agents/storage/acp-agent-store'
import { DbAcpAgentStore } from '../../lib/agents/storage/acp-agent-store'
import { resolveLLMConfig } from '../../lib/clients/llm/config'
import {
  type ConversationStore,
  DbConversationStore,
  type SaveConversationInput,
} from '../../lib/conversations/conversation-store'
import { logger } from '../../lib/logger'
import { MemoryService } from '../../lib/memory/memory-service'
import type { KlavisService } from '../services/klavis'
import type {
  BrowserMcpModule,
  BrowserToolLease,
} from '../services/mcp/browser-mcp-module'
import type { ServerActivity } from '../services/server-activity'
import type {
  AcpChatRequest,
  BrowserContext,
  ChatRequest,
  HydratedBrowserOsChatRequest,
  HydratedChatRequest,
  WarmChatRequest,
} from '../types'
import { resolveBrowserContextPageIds } from '../utils/resolve-browser-context-page-ids'
import { shouldPersist } from './chat-persistence-mode'
import {
  describeMcpChange,
  describeModeChange,
  describeWorkspaceChange,
} from './chat-service.helpers'
import {
  ConversationRunAlreadyActiveError,
  type ConversationRunSnapshot,
  ConversationRuns,
  type ConversationTabGroupPresentation,
} from './conversation-runs'

export interface ChatServiceDeps {
  sessionStore: SessionStore
  klavis?: KlavisService
  browser: Browser
  browserMcp: Pick<BrowserMcpModule, 'createLease'>
  browserosId?: string
  aiSdkDevtoolsEnabled?: boolean
  serverPort: number
  resourcesDir?: string | null
  activity?: ServerActivity
  acpAgentStore?: Pick<AcpAgentStore, 'get'>
  acpRuntime?: Pick<AcpAgentRuntime, 'stream' | 'close' | 'warm' | 'steer'>
  conversationStore?: Pick<ConversationStore, 'get' | 'save'>
  conversationRuns?: ConversationRuns
  /** Injectable so chat tests do not need a database or a model. */
  memory?: Pick<MemoryService, 'retrieve' | 'learn'>
}

export class ChatService {
  private acpAgentStore: Pick<AcpAgentStore, 'get'> | undefined
  private acpRuntime:
    | Pick<AcpAgentRuntime, 'stream' | 'close' | 'warm' | 'steer'>
    | undefined
  private readonly acpMessages = new Map<string, UIMessage[]>()
  private readonly acpConversationAgents = new Map<string, string>()
  private readonly acpToolLeases = new Map<
    string,
    {
      agentId: string
      fingerprint: string
      lease: BrowserToolLease
      outputFileAccess: BrowserOutputFileAccess
    }
  >()
  private conversationStore: Pick<ConversationStore, 'get' | 'save'> | undefined
  private readonly conversationRuns: ConversationRuns
  private memoryService: Pick<MemoryService, 'retrieve' | 'learn'> | undefined

  constructor(private deps: ChatServiceDeps) {
    this.acpAgentStore = deps.acpAgentStore
    this.acpRuntime = deps.acpRuntime
    this.conversationStore = deps.conversationStore
    this.conversationRuns =
      deps.conversationRuns ?? new ConversationRuns({ activity: deps.activity })
  }

  async processMessage(
    request: HydratedChatRequest,
    _requestAbortSignal: AbortSignal,
  ): Promise<Response> {
    // A goal is per conversation and outlives the process, so it is loaded
    // before the turn decides whether to run a goal loop.
    await hydrateGoal(request.conversationId)
    if (request.goal === null) {
      clearGoal(request.conversationId)
    } else if (typeof request.goal === 'string' && request.goal.length > 0) {
      setGoal(request.conversationId, request.goal)
    }

    try {
      await this.startRun(request)
    } catch (error) {
      if (error instanceof ConversationRunAlreadyActiveError) {
        return Response.json(
          { error: 'An agent turn is already running' },
          { status: 409 },
        )
      }
      if (error instanceof ChatRequestError) return error.response
      throw error
    }

    return createUIMessageStreamResponse({
      stream: this.conversationRuns.subscribe(request.conversationId),
    })
  }

  /**
   * Adds a message to the turn that is already running.
   *
   * Returns false when nothing is live, so the caller can fall back to an
   * ordinary send. A delivered message never stops the run: the model path
   * folds it into the next model step, and the ACP path injects a steering
   * prompt, downgrading to the next turn if the CLI refuses.
   */
  async steer(conversationId: string, message: string): Promise<boolean> {
    // Delivery is owned by whoever is running: the model path drains the queue
    // at its next step, and an ACP run has a handler that injects the message
    // into the live CLI turn. Neither stops the run.
    return this.conversationRuns.steer(conversationId, message)
  }

  /**
   * Best-effort injection into the live CLI turn. A refusal is not an error:
   * the run manager keeps the message and delivers it as the next turn.
   */
  private async injectAcpSteer(
    request: AcpChatRequest,
    message: string,
  ): Promise<boolean> {
    const delivered = await this.getAcpRuntime()
      .steer({
        agentId: request.target.agentId,
        conversationId: request.conversationId,
        text: message,
      })
      .catch(() => false)
    if (delivered) this.appendAcpSteerToHistory(request, message)
    return delivered
  }

  private appendAcpSteerToHistory(
    request: AcpChatRequest,
    message: string,
  ): void {
    const historyKey = `${request.target.agentId}:${request.conversationId}`
    const history = this.acpMessages.get(historyKey)
    if (!history) return
    history.push({
      id: crypto.randomUUID(),
      role: 'user',
      parts: [{ type: 'text', text: message }],
    })
  }

  private async startRun(
    request: HydratedChatRequest,
    steers: readonly string[] = [],
  ): Promise<void> {
    const isAcp =
      request.target.type === 'claude' ||
      request.target.type === 'codex' ||
      request.target.type === 'custom'

    await this.conversationRuns.start({
      conversationId: request.conversationId,
      messages: [],
      panelTabIds: browserContextTabIds(request.browserContext),
      panelsVisible: !request.isScheduledTask,
      steers,
      tabGroup: request.isScheduledTask
        ? undefined
        : conversationTabGroup(request),
      createStream: async (abortSignal, _runId, updateMessages, steer) => {
        steer.register((message) => {
          if (!isAcp) return false
          return this.injectAcpSteer(request as AcpChatRequest, message)
        })
        return await this.createTurnStream(
          request,
          isAcp,
          abortSignal,
          updateMessages,
        )
      },
      // Undelivered instructions become the next turn instead of being lost.
      // Only a turn that ended on its own chains: a stop or a failure must not
      // immediately restart the agent.
      onSettled: (status, leftovers) => {
        if (status !== 'completed' || leftovers.length === 0) return
        void this.startFollowUp(request, leftovers).catch((error) => {
          logger.warn('Follow-up turn failed to start', {
            conversationId: request.conversationId,
            error: error instanceof Error ? error.message : String(error),
          })
        })
      },
    })
  }

  private async startFollowUp(
    request: HydratedChatRequest,
    messages: readonly string[],
  ): Promise<void> {
    if (
      this.conversationRuns.getSnapshot(request.conversationId)?.status ===
      'running'
    ) {
      return
    }
    // The undelivered instruction becomes the next turn's user message, so the
    // agent continues from what the user actually asked, not from the prompt
    // that started the previous turn.
    const followUp = {
      ...request,
      message: messages.join('\n\n'),
    } as HydratedChatRequest
    await this.startRun(followUp)
  }

  /**
   * One user turn plus the goal loop around it.
   *
   * Without a goal this is exactly one turn. With one, the loop re-enters the
   * model every time the turn ends while the goal is still active, so a
   * progress update or a summary cannot end the work. Only `goal_complete`,
   * `goal_blocked`, a stop, or an empty turn (which would otherwise spin
   * forever at zero cost) ends it.
   */
  private async createTurnStream(
    request: HydratedChatRequest,
    isAcp: boolean,
    abortSignal: AbortSignal,
    updateMessages: (messages: UIMessage[]) => boolean,
  ): Promise<ReadableStream<UIMessageChunk>> {
    if (!activeGoal(request.conversationId)) {
      return this.runTurn(request, isAcp, abortSignal, updateMessages)
    }

    return createUIMessageStream({
      execute: async ({ writer }) => {
        await this.runGoalLoop(
          request,
          isAcp,
          abortSignal,
          updateMessages,
          writer,
        )
      },
    })
  }

  private async runGoalLoop(
    request: HydratedChatRequest,
    isAcp: boolean,
    abortSignal: AbortSignal,
    updateMessages: (messages: UIMessage[]) => boolean,
    writer: { write(chunk: UIMessageChunk): void },
  ): Promise<void> {
    let message = request.message
    let iterations = 0
    while (!abortSignal.aborted) {
      const turnRequest = { ...request, message } as HydratedChatRequest
      const turn = await this.runTurn(
        turnRequest,
        isAcp,
        abortSignal,
        updateMessages,
      )
      const producedOutput = await forwardTurn(turn, writer)
      if (abortSignal.aborted) return
      if (isAcp) this.settleAcpGoalFromText(request)
      if (!activeGoal(request.conversationId)) return
      iterations += 1
      // Nothing was produced and no tools ran: re-entering would repeat an
      // empty message forever. Stop and say so rather than spin.
      if (!producedOutput) {
        logger.warn('Goal loop stopped after an empty turn', {
          conversationId: request.conversationId,
          iterations,
        })
        return
      }
      message = GOAL_CONTINUE_MESSAGE
    }
  }

  /**
   * ACP agents have no goal tools, so they report the terminal state in their
   * final message instead.
   */
  private settleAcpGoalFromText(request: HydratedChatRequest): void {
    if (getGoal(request.conversationId)?.status !== 'active') return
    const lastText = this.lastAcpAssistantText(request as AcpChatRequest)
    const outcome = lastText ? goalOutcomeFromText(lastText) : undefined
    if (outcome) {
      finishGoal(request.conversationId, outcome.status, outcome.message)
    }
  }

  private lastAcpAssistantText(request: AcpChatRequest): string | undefined {
    const history = this.acpMessages.get(
      `${request.target.agentId}:${request.conversationId}`,
    )
    if (!history) return undefined
    for (let index = history.length - 1; index >= 0; index--) {
      const message = history[index]
      if (message?.role !== 'assistant') continue
      const text = message.parts
        .filter(
          (part): part is { type: 'text'; text: string } =>
            part.type === 'text',
        )
        .map((part) => part.text)
        .join('\n')
      if (text.trim()) return text
    }
    return undefined
  }

  private async runTurn(
    request: HydratedChatRequest,
    isAcp: boolean,
    abortSignal: AbortSignal,
    updateMessages: (messages: UIMessage[]) => boolean,
  ): Promise<ReadableStream<UIMessageChunk>> {
    if (isAcp) {
      return await this.processAcpMessage(
        request as AcpChatRequest,
        abortSignal,
        updateMessages,
      )
    }
    return await this.processBrowserOsMessage(
      request as HydratedBrowserOsChatRequest,
      abortSignal,
      updateMessages,
    )
  }

  async getRunSnapshot(
    conversationId: string,
  ): Promise<ConversationRunSnapshot | undefined> {
    return await this.conversationRuns.getPreparedSnapshot(conversationId)
  }

  runningConversationIds(): string[] {
    return this.conversationRuns.runningConversationIds()
  }

  subscribe(
    conversationId: string,
    runId?: string,
  ): ReadableStream<UIMessageChunk> | undefined {
    if (!this.conversationRuns.getSnapshot(conversationId)) return undefined
    return this.conversationRuns.subscribe(conversationId, runId)
  }

  /**
   * Starts the ACP process for a conversation ahead of its first message.
   *
   * It reuses the tool lease the first turn would create, so the warmed process
   * already holds the capability token the turn will use. The turn itself then
   * finds a matching session and skips the CLI cold start.
   */
  async warmAcp(
    request: WarmChatRequest & { conversationId: string },
  ): Promise<void> {
    const agent = await this.getAcpAgentStore().get(request.target.agentId)
    if (!agent || agent.type !== request.target.type) return

    const browserContext = await resolveBrowserContextPageIds(
      this.deps.browser,
      request.browserContext,
    )
    const acpToolLease = this.getOrCreateAcpToolLease(
      agent.id,
      request,
      browserContext,
    )

    await this.getAcpRuntime().warm({
      agent: {
        ...agent,
        // Mirror the turn's overrides so the warmed policy fingerprint matches.
        modelId: request.modelId ?? agent.modelId,
        workingDirectory: request.userWorkingDir ?? agent.workingDirectory,
      },
      conversationId: request.conversationId,
      browserToolLeaseToken: acpToolLease.token,
      readOnly: request.mode === 'chat',
      accessMode: request.accessMode,
      browserContext,
    })
  }

  removePanelTab(tabId: number): void {
    this.conversationRuns.removePanelTab(tabId)
  }

  async stop(conversationId: string): Promise<boolean> {
    return await this.conversationRuns.stop(conversationId)
  }

  subscribePanelAssignments() {
    return this.conversationRuns.subscribePanelAssignments()
  }

  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: session changes and message persistence must share one ordered transaction
  private async processBrowserOsMessage(
    request: HydratedBrowserOsChatRequest,
    abortSignal: AbortSignal,
    updateMessages: (messages: UIMessage[]) => boolean,
  ): Promise<ReadableStream<UIMessageChunk>> {
    const { sessionStore } = this.deps

    const llmConfig = await resolveLLMConfig(request, this.deps.browserosId)

    let session = sessionStore.get(request.conversationId)

    const agentConfig: ResolvedAgentConfig = {
      conversationId: request.conversationId,
      provider: llmConfig.provider,
      providerId: llmConfig.providerId,
      model: llmConfig.model,
      apiKey: llmConfig.apiKey,
      baseUrl: llmConfig.baseUrl,
      headers: llmConfig.headers,
      upstreamProvider: llmConfig.upstreamProvider,
      resourceName: llmConfig.resourceName,
      region: llmConfig.region,
      accessKeyId: llmConfig.accessKeyId,
      secretAccessKey: llmConfig.secretAccessKey,
      sessionToken: llmConfig.sessionToken,
      accountId: llmConfig.accountId,
      reasoningEffort: request.reasoningEffort,
      reasoningSummary: request.reasoningSummary,
      contextWindowSize: request.contextWindowSize,
      userSystemPrompt: request.userSystemPrompt,
      workingDir: request.userWorkingDir,
      supportsImages: request.supportsImages,
      supportsReasoning: request.supportsReasoning,
      chatMode: request.mode === 'chat',
      accessMode: request.accessMode,
      isScheduledTask: request.isScheduledTask,
      origin: request.origin,
      declinedApps: request.declinedApps,
      browserosId: this.deps.browserosId,
    }

    let isNewSession = false
    const contextChanges: string[] = []

    const mcpServerKey = this.buildMcpServerKey(request.browserContext)

    // Snapshot the inputs the cached session was built with, before any
    // rebuild. rebuildSession restamps these, so both change detection and the
    // notices below must read from this snapshot, not from the (possibly
    // rebuilt) session.
    const requestChatMode = agentConfig.chatMode ?? false
    const requestAccessMode = agentConfig.accessMode ?? 'full'
    const prior = session && {
      mcpServerKey: session.mcpServerKey,
      workingDir: session.workingDir,
      chatMode: session.chatMode,
      accessMode: session.accessMode,
    }

    const mcpChanged = !!prior && prior.mcpServerKey !== mcpServerKey
    const workspaceChanged =
      !!prior && prior.workingDir !== request.userWorkingDir
    const modeChanged = !!prior && prior.chatMode !== requestChatMode
    const accessModeChanged = !!prior && prior.accessMode !== requestAccessMode

    // One rebuild reflects every change, because rebuildSession reads the
    // current agentConfig, mcpServerKey, and request. Switching to chat mode
    // drops the agent's record of tool calls it already made
    // (sanitizeMessagesForToolset removes parts the narrower toolset lacks) and
    // switching back does not restore them.
    if (
      session &&
      (mcpChanged || workspaceChanged || modeChanged || accessModeChanged)
    ) {
      logger.info('Rebuilding session for mid-conversation input changes', {
        conversationId: request.conversationId,
        mcpChanged,
        workspaceChanged,
        modeChanged,
        accessModeChanged,
      })
      session = await this.rebuildSession(
        session,
        request,
        agentConfig,
        mcpServerKey,
      )
    }

    // Emit one notice per change, reading pre-rebuild values from `prior`.
    // Independent of how many rebuilds ran (at most one), so a turn that
    // changes several inputs still tells the model about each of them.
    if (mcpChanged && prior) {
      contextChanges.push(describeMcpChange(prior.mcpServerKey, mcpServerKey))
    }
    if (workspaceChanged && prior) {
      contextChanges.push(
        describeWorkspaceChange(
          prior.workingDir,
          request.userWorkingDir,
          requestChatMode,
        ),
      )
    }
    if (modeChanged) {
      contextChanges.push(
        describeModeChange(requestChatMode, !!request.userWorkingDir),
      )
    }

    if (!session) {
      isNewSession = true
      let scheduledPageId: number | undefined
      let browserContext = await resolveBrowserContextPageIds(
        this.deps.browser,
        request.browserContext,
      )
      if (request.isScheduledTask) {
        try {
          scheduledPageId = await this.deps.browser.newPage('about:blank', {
            background: true,
          })
          let scheduledWindowId: number | undefined
          try {
            const scheduledPage = (await this.deps.browser.listPages()).find(
              (page) => page.pageId === scheduledPageId,
            )
            scheduledWindowId = scheduledPage?.windowId
          } catch (error) {
            logger.warn('Failed to look up scheduled page metadata', {
              conversationId: request.conversationId,
              pageId: scheduledPageId,
              error: error instanceof Error ? error.message : String(error),
            })
          }
          browserContext = {
            ...browserContext,
            windowId: scheduledWindowId,
            selectedTabs: undefined,
            tabs: undefined,
            activeTab: {
              id: scheduledPageId,
              pageId: scheduledPageId,
              url: 'about:blank',
              title: 'Scheduled Task',
            },
          }
          logger.info('Created background page for scheduled task', {
            conversationId: request.conversationId,
            pageId: scheduledPageId,
            windowId: scheduledWindowId,
          })
        } catch (error) {
          logger.warn(
            'Failed to create scheduled page, using default browser context',
            {
              error: error instanceof Error ? error.message : String(error),
            },
          )
        }
      }

      const outputFileAccess = createBrowserOutputFileAccess()
      const { agent, browserToolLease } = await this.createBrowserOsAgent(
        agentConfig,
        browserContext,
        outputFileAccess,
      )
      session = {
        agent,
        browserToolLease,
        scheduledPageId,
        browserContext,
        mcpServerKey,
        workingDir: request.userWorkingDir,
        chatMode: requestChatMode,
        accessMode: requestAccessMode,
        outputFileAccess,
      }
      sessionStore.set(request.conversationId, session)
    }

    if (isNewSession) {
      if (shouldPersist(request)) {
        const stored = await this.getConversationStore().get(
          request.conversationId,
        )
        // Only reuse a record this target owns; a conversationId shared with an
        // ACP agent must not bleed its history into the BrowserOS agent.
        if (stored?.messages.length && stored.targetType === 'browseros') {
          session.agent.messages = stored.messages
          logger.info('Hydrated conversation history from database', {
            conversationId: request.conversationId,
            messageCount: stored.messages.length,
          })
        }
      } else if (request.previousConversation?.length) {
        for (const msg of request.previousConversation) {
          if (!msg.content.trim()) continue
          session.agent.messages.push({
            id: crypto.randomUUID(),
            role: msg.role === 'assistant' ? 'assistant' : 'user',
            parts: [{ type: 'text', text: msg.content }],
          })
        }
        logger.info('Injected previous conversation history', {
          conversationId: request.conversationId,
          messageCount: request.previousConversation.length,
        })
      }
    }

    const messageContext = request.isScheduledTask
      ? (session.browserContext ?? request.browserContext)
      : request.browserContext
    // Scheduled tasks already have correct internal pageIds from browser.newPage();
    // resolving them again would pass those to resolveTabIds, which expects Chrome
    // tab IDs.
    const resolvedMessageContext = request.isScheduledTask
      ? messageContext
      : await resolveBrowserContextPageIds(this.deps.browser, messageContext)
    // The native MCP client survives across turns, while the active browser
    // window does not. Refresh server-owned context before activating this run
    // so request-scoped MCP servers use the current targeting defaults.
    session.browserContext = resolvedMessageContext
    session.browserToolLease.updateBrowserContext(resolvedMessageContext)
    // Memory is read before the message is wrapped, so the prompt carries it
    // alongside the page. A disabled toggle or an incognito turn skips the
    // read entirely rather than leaving the block empty.
    const memory = this.shouldUseMemory(request)
      ? await this.getMemory().retrieve(request.message, request.conversationId)
      : undefined
    const userContent = formatUserMessage(
      request.message,
      resolvedMessageContext,
      request.selectedText,
      request.selectedTextSource,
      memory,
    )

    const contextPrefix =
      contextChanges.length > 0
        ? `${contextChanges.map((c) => `[Context: ${c}]`).join('\n')}\n\n`
        : ''

    // Persist the *raw* user text in session.agent.messages so it
    // round-trips clean to the client's useChat state and to any
    // future history reload. The wrapped form (browser context +
    // <selected_text> + <USER_QUERY>) is built as a transient prompt
    // copy below — the LLM sees it, the user-visible state never
    // does.
    const messagesBeforeTurn = [...session.agent.messages]
    // A turn owns its steers. Clearing here means a steer delivered in an
    // earlier turn is never replayed into this one on a reused session.
    session.steered = []
    session.agent.appendUserMessage(request.message)
    const promptUserText = contextPrefix + userContent
    const wrappedUserMessageId =
      session.agent.messages[session.agent.messages.length - 1]?.id

    // Strip reasoning from the request copy only. session.agent.messages keeps
    // reasoning so it still persists to SQLite and renders in the client history;
    // the model must not see replayed reasoning (see stripReasoningParts).
    const promptUiMessages: UIMessage[] = stripReasoningParts(
      filterValidMessages(session.agent.messages),
    ).map((message) =>
      message.id === wrappedUserMessageId && message.role === 'user'
        ? {
            ...message,
            parts: [{ type: 'text' as const, text: promptUserText }],
          }
        : message,
    )

    // Publish canonical display history before model work can call loopback MCP
    // or a second panel hydrates this server-owned run.
    updateMessages(session.agent.messages)

    try {
      const stream = await createAgentUIStream({
        agent: session.agent.toolLoopAgent,
        uiMessages: promptUiMessages,
        abortSignal,
        // Without this the SDK substitutes its masking default, which discards
        // the status code, provider code, and message of every mid-stream
        // failure - including every rate limit and credit exhaustion.
        onError: (error: unknown) => {
          logger.error('Agent stream failed', {
            conversationId: request.conversationId,
            provider: agentConfig.provider,
            model: agentConfig.model,
            message: error instanceof Error ? error.message : String(error),
          })
          return toChatErrorText(error, { provider: agentConfig.provider })
        },
        onFinish: async ({ messages }: { messages: UIMessage[] }) => {
          const restored = messages.map((message) =>
            message.id === wrappedUserMessageId && message.role === 'user'
              ? {
                  ...message,
                  parts: [{ type: 'text' as const, text: request.message }],
                }
              : message,
          )
          // Mid-run instructions were folded into the model prompt, not into the
          // SDK's message list, so they are merged back here. Without this the
          // next turn reloads a transcript that has lost them.
          const steered = session.steered?.splice(0) ?? []
          session.agent.messages = filterValidMessages(
            insertSteerMessages(restored, steered, (text) => ({
              id: crypto.randomUUID(),
              role: 'user' as const,
              parts: [{ type: 'text' as const, text }],
            })),
          )
          updateMessages(session.agent.messages)

          // Only persist a turn that produced an assistant reply. A stream that
          // errored before any output leaves the history ending on the user
          // message; persisting that corrupts durable history, because the next
          // turn reloads it and appends another user message, and the provider
          // rejects back-to-back user messages.
          const turnCompleted =
            session.agent.messages[session.agent.messages.length - 1]?.role ===
            'assistant'

          logger.info('Agent execution complete', {
            conversationId: request.conversationId,
            totalMessages: session.agent.messages.length,
            turnCompleted,
          })

          if (shouldPersist(request) && turnCompleted) {
            await this.persistConversation({
              id: request.conversationId,
              messages: session.agent.messages,
              targetType: 'browseros',
              origin: request.origin,
              providerId: agentConfig.providerId,
              modelId: agentConfig.model,
            })

            // Durable history now holds this turn, so it is safe to learn from
            // it. Deliberately not awaited: extraction is a model call, and the
            // user's stream is already complete.
            if (memory) {
              const assistantMessage = lastAssistantText(session.agent.messages)
              if (assistantMessage) {
                void this.getMemory().learn({
                  conversationId: request.conversationId,
                  userMessage: request.message,
                  assistantMessage,
                  candidates: memory,
                })
              }
            }
          }

          if (session.scheduledPageId) {
            const pageId = session.scheduledPageId
            session.scheduledPageId = undefined
            this.closeScheduledPage(pageId, request.conversationId)
          }
        },
      })

      return stream
    } catch (error) {
      session.agent.messages = messagesBeforeTurn
      updateMessages(messagesBeforeTurn)
      throw error
    }
  }

  async deleteSession(
    conversationId: string,
  ): Promise<{ deleted: boolean; sessionCount: number }> {
    const runDeleted = await this.conversationRuns.delete(conversationId)
    let acpDeleted = false
    const acpAgentId = this.acpConversationAgents.get(conversationId)
    if (acpAgentId) {
      await this.getAcpRuntime().close(acpAgentId, conversationId, {
        discardPersistentState: true,
      })
      this.acpConversationAgents.delete(conversationId)
      this.acpMessages.delete(`${acpAgentId}:${conversationId}`)
      this.acpToolLeases.get(conversationId)?.lease.revoke()
      this.acpToolLeases.delete(conversationId)
      acpDeleted = true
    }

    const session = this.deps.sessionStore.get(conversationId)
    if (session?.scheduledPageId) {
      const pageId = session.scheduledPageId
      session.scheduledPageId = undefined
      this.closeScheduledPage(pageId, conversationId)
    }
    const deleted = await this.deps.sessionStore.delete(conversationId)
    return {
      deleted: deleted || acpDeleted || runDeleted,
      sessionCount: this.deps.sessionStore.count(),
    }
  }

  isAcpSession(conversationId: string): boolean {
    return this.acpConversationAgents.has(conversationId)
  }

  private async processAcpMessage(
    request: AcpChatRequest,
    abortSignal: AbortSignal,
    updateMessages: (messages: UIMessage[]) => boolean,
  ): Promise<ReadableStream<UIMessageChunk>> {
    const agent = await this.getAcpAgentStore().get(request.target.agentId)
    if (!agent) {
      throw new ChatRequestError(
        Response.json({ error: 'Unknown agent' }, { status: 404 }),
      )
    }
    if (agent.type !== request.target.type) {
      throw new ChatRequestError(
        Response.json({ error: 'Agent type mismatch' }, { status: 400 }),
      )
    }

    const browserContext = await resolveBrowserContextPageIds(
      this.deps.browser,
      request.browserContext,
    )
    const acpToolLease = this.getOrCreateAcpToolLease(
      agent.id,
      request,
      browserContext,
    )
    const memory = this.shouldUseMemory(request)
      ? await this.getMemory().retrieve(request.message, request.conversationId)
      : undefined
    const userContent = formatUserMessage(
      request.message,
      browserContext,
      request.selectedText,
      request.selectedTextSource,
      memory,
    )
    const promptBase = request.userSystemPrompt?.trim()
      ? `${request.userSystemPrompt.trim()}\n\n${userContent}`
      : userContent
    // ACP agents have no goal tools, so the standing goal travels in the prompt
    // and the agent reports the terminal state in its final text.
    const activeGoalText = activeGoal(request.conversationId)?.text
    const promptText = activeGoalText
      ? `${promptBase}\n\n<goal>\n${activeGoalText}\n\nKeep working on this goal until it is achieved and verified. Do not end the turn with a plan, a progress update, or a partial result. When the outcome exists and you have checked it, end your final message with "GOAL_COMPLETE: <one line summary>". If something only the user can resolve stops you, end with "GOAL_BLOCKED: <exactly what you need>".\n</goal>`
      : promptBase
    const historyKey = `${agent.id}:${request.conversationId}`
    const history: UIMessage[] =
      this.acpMessages.get(historyKey) ??
      (await this.loadAcpDisplayHistory(agent.id, request))
    const priorHistoryLength = history.length
    const messageId = crypto.randomUUID()
    const files = (request.attachments ?? []).map((attachment) => ({
      type: 'file' as const,
      mediaType: attachment.mediaType,
      url: attachment.data.startsWith('data:')
        ? attachment.data
        : `data:${attachment.mediaType};base64,${attachment.data}`,
    }))
    const visibleUserMessage: UIMessage = {
      id: messageId,
      role: 'user',
      parts: [
        ...(request.message
          ? [{ type: 'text' as const, text: request.message }]
          : []),
        ...files,
      ],
    }
    history.push(visibleUserMessage)
    this.acpMessages.set(historyKey, history)
    this.acpConversationAgents.set(request.conversationId, agent.id)
    const promptMessages = history.map((message) =>
      message.id === messageId
        ? {
            ...message,
            parts: [{ type: 'text' as const, text: promptText }, ...files],
          }
        : message,
    )
    const streamInput: AcpAgentStreamInput = {
      agent: {
        ...agent,
        // A per-conversation model overrides the agent's saved default. It is
        // part of the session policy, so changing it restarts only this
        // conversation's CLI process.
        modelId: request.modelId ?? agent.modelId,
        workingDirectory: request.userWorkingDir ?? agent.workingDirectory,
      },
      conversationId: request.conversationId,
      browserToolLeaseToken: acpToolLease.token,
      readOnly: request.mode === 'chat',
      accessMode: request.accessMode,
      messages: promptMessages,
      browserContext,
      abortSignal,
      onFinish: async ({ messages, isAborted }) => {
        const existingIds = new Set(history.map((message) => message.id))
        history.push(
          ...messages.filter((message) => !existingIds.has(message.id)),
        )
        updateMessages(history)

        // Same rule as the LLM path above: an incognito turn never reaches
        // SQLite, and a turn without an assistant reply is not durable history
        // (the next turn would append a second user message).
        const turnCompleted =
          !isAborted && history[history.length - 1]?.role === 'assistant'
        if (shouldPersist(request) && turnCompleted) {
          await this.persistConversation({
            id: request.conversationId,
            messages: history,
            targetType: agent.type,
            origin: request.origin,
            agentId: agent.id,
            modelId: streamInput.agent.modelId,
          })

          if (memory) {
            const assistantMessage = lastAssistantText(history)
            if (assistantMessage) {
              void this.getMemory().learn({
                conversationId: request.conversationId,
                userMessage: request.message,
                assistantMessage,
                candidates: memory,
              })
            }
          }
        }
      },
    }
    // The run already authorizes this conversation before ACP stream setup;
    // publish display history before the persistent process can call MCP.
    updateMessages(history)
    let stream: ReadableStream<UIMessageChunk>
    try {
      stream = await this.getAcpRuntime().stream(streamInput)
    } catch (error) {
      history.length = priorHistoryLength
      updateMessages(history)
      if (error instanceof AcpAgentSessionBusyError) {
        throw new ChatRequestError(
          Response.json(
            { error: 'An agent turn is already running' },
            { status: 409 },
          ),
        )
      }
      if (!(error instanceof AcpAgentPreparationError)) throw error
      stream = createUIMessageStream({
        execute({ writer }) {
          writer.write({ type: 'error', errorText: error.message })
        },
      })
    }
    return stream
  }

  private getAcpAgentStore(): Pick<AcpAgentStore, 'get'> {
    this.acpAgentStore ??= new DbAcpAgentStore()
    return this.acpAgentStore
  }

  private getAcpRuntime(): Pick<
    AcpAgentRuntime,
    'stream' | 'close' | 'warm' | 'steer'
  > {
    this.acpRuntime ??= new AcpAgentRuntime({
      serverPort: this.deps.serverPort,
      resourcesDir: this.deps.resourcesDir,
    })
    return this.acpRuntime
  }

  private getConversationStore(): Pick<ConversationStore, 'get' | 'save'> {
    this.conversationStore ??= new DbConversationStore()
    return this.conversationStore
  }

  private getMemory(): Pick<MemoryService, 'retrieve' | 'learn'> {
    this.memoryService ??=
      this.deps.memory ??
      new MemoryService({ browserosId: this.deps.browserosId })
    return this.memoryService
  }

  /**
   * Memory needs durable history to learn from, so an incognito turn
   * (`persist: false`) disables it even when the client leaves the toggle on.
   * The per-conversation switch is the explicit `memoryEnabled` field.
   */
  private shouldUseMemory(request: {
    persist?: boolean
    historyMode?: 'local' | 'cloud'
    isScheduledTask?: boolean
    memoryEnabled?: boolean
  }): boolean {
    return request.memoryEnabled !== false && shouldPersist(request)
  }

  private getOrCreateAcpToolLease(
    agentId: string,
    request: { conversationId: string; mode?: 'chat' | 'agent' },
    browserContext: BrowserContext | undefined,
  ): BrowserToolLease {
    const readOnly = request.mode === 'chat'
    // Only the agent identity and the read-only flag require a new capability.
    // The browser context is refreshed in place instead: re-minting the token
    // on every context change restarts the ACP agent process, and a custom
    // agent re-opens its workspace window on each fresh connection.
    const fingerprint = JSON.stringify({ agentId, readOnly })
    const existing = this.acpToolLeases.get(request.conversationId)
    if (existing?.fingerprint === fingerprint) {
      existing.lease.updateBrowserContext(browserContext)
      return existing.lease
    }

    existing?.lease.revoke()
    const outputFileAccess =
      existing?.outputFileAccess ?? createBrowserOutputFileAccess()
    const lease = this.deps.browserMcp.createLease({
      conversationId: request.conversationId,
      readOnly,
      outputFileAccess,
      browserContext,
      source: 'acp',
    })
    this.acpToolLeases.set(request.conversationId, {
      agentId,
      fingerprint,
      lease,
      outputFileAccess,
    })
    return lease
  }

  // Best-effort: a persistence failure must not fail an already-streamed turn.
  private async persistConversation(
    input: SaveConversationInput,
  ): Promise<void> {
    try {
      await this.getConversationStore().save(input)
    } catch (error) {
      logger.warn('Failed to persist conversation history', {
        conversationId: input.id,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  // ACP continuity lives in acpx; SQLite holds a display copy. On a cold turn
  // (e.g. after a restart) re-seed from that copy before falling back to the
  // client-supplied history.
  private async loadAcpDisplayHistory(
    agentId: string,
    request: AcpChatRequest,
  ): Promise<UIMessage[]> {
    try {
      const stored = await this.getConversationStore().get(
        request.conversationId,
      )
      // Only reuse the display copy when it belongs to this agent; the in-memory
      // key is agent-scoped, so a shared conversationId must not cross agents.
      if (stored?.messages.length && stored.agentId === agentId) {
        return stored.messages
      }
    } catch (error) {
      logger.warn('Failed to load ACP display history', {
        conversationId: request.conversationId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
    return (request.previousConversation ?? []).map((message) => ({
      id: crypto.randomUUID(),
      role: message.role,
      parts: [{ type: 'text' as const, text: message.content }],
    }))
  }

  private closeScheduledPage(pageId: number, conversationId: string): void {
    this.deps.browser.closePage(pageId).catch((error) => {
      logger.warn('Failed to close scheduled page', {
        pageId,
        conversationId,
        error: error instanceof Error ? error.message : String(error),
      })
    })
  }

  private async rebuildSession(
    session: AgentSession,
    request: ChatRequest,
    agentConfig: ResolvedAgentConfig,
    mcpServerKey: string,
  ): Promise<AgentSession> {
    const previousMessages = session.agent.messages
    // The old capability stops authorizing calls before the replacement agent
    // performs any asynchronous MCP cleanup.
    session.browserToolLease.revoke()
    this.deps.sessionStore.remove(request.conversationId)
    await session.agent.dispose()

    const browserContext = agentConfig.isScheduledTask
      ? (session.browserContext ??
        (await resolveBrowserContextPageIds(
          this.deps.browser,
          request.browserContext,
        )))
      : await resolveBrowserContextPageIds(
          this.deps.browser,
          request.browserContext,
        )
    const outputFileAccess =
      session.outputFileAccess ?? createBrowserOutputFileAccess()
    const { agent, browserToolLease } = await this.createBrowserOsAgent(
      agentConfig,
      browserContext,
      outputFileAccess,
    )
    const newSession: AgentSession = {
      agent,
      browserToolLease,
      scheduledPageId: session.scheduledPageId,
      browserContext,
      mcpServerKey,
      workingDir: request.userWorkingDir,
      chatMode: agentConfig.chatMode ?? false,
      accessMode: agentConfig.accessMode ?? 'full',
      outputFileAccess,
    }
    newSession.agent.messages = sanitizeMessagesForToolset(
      previousMessages,
      agent.toolNames,
    )
    this.deps.sessionStore.set(request.conversationId, newSession)
    return newSession
  }

  /** Mints the capability before constructing the loopback MCP client. */
  private async createBrowserOsAgent(
    agentConfig: ResolvedAgentConfig,
    browserContext: BrowserContext | undefined,
    outputFileAccess: BrowserOutputFileAccess,
  ): Promise<{ agent: AiSdkAgent; browserToolLease: BrowserToolLease }> {
    const browserToolLease = this.deps.browserMcp.createLease({
      conversationId: agentConfig.conversationId,
      readOnly: agentConfig.chatMode ?? false,
      outputFileAccess,
      browserContext,
      source: 'chat',
    })
    try {
      const agent = await AiSdkAgent.create({
        resolvedConfig: agentConfig,
        serverPort: this.deps.serverPort,
        browserToolLeaseToken: browserToolLease.token,
        browserContext,
        browserosId: this.deps.browserosId,
        aiSdkDevtoolsEnabled: this.deps.aiSdkDevtoolsEnabled,
        outputFileAccess,
        // Steering queue for this conversation. The agent drains it at each
        // model step, so a message typed mid-run reaches the model immediately.
        // The drained text is also recorded on the session so it can be merged
        // into durable history when the turn ends.
        drainSteers: () => {
          const texts = this.conversationRuns.takeSteers(
            agentConfig.conversationId,
          )
          const live = this.deps.sessionStore.get(agentConfig.conversationId)
          if (!live) return texts
          live.steered ??= []
          if (texts.length > 0) live.steered.push(...texts)
          // The whole turn's set, so every later step keeps seeing it and no
          // earlier turn's steer leaks into this one.
          return [...live.steered]
        },
      })
      return { agent, browserToolLease }
    } catch (error) {
      browserToolLease.revoke()
      throw error
    }
  }

  private buildMcpServerKey(browserContext?: BrowserContext): string {
    const managed = browserContext?.enabledMcpServers?.slice().sort() ?? []
    const custom =
      browserContext?.customMcpServers?.map((s) => s.url).sort() ?? []
    const klavisState =
      managed.length > 0
        ? `klavis:${this.deps.klavis?.getProxyStatus().state ?? 'disabled'}`
        : null
    return [klavisState, ...managed, ...custom].filter(Boolean).join(',')
  }
}

/** Carries an intentional HTTP result through the run's stream factory. */
class ChatRequestError extends Error {
  constructor(readonly response: Response) {
    super(`Chat request failed with status ${response.status}`)
    this.name = 'ChatRequestError'
  }
}

/** The latest assistant prose, which is what memory extraction reads. */
function lastAssistantText(messages: UIMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message?.role !== 'assistant') continue
    return message.parts
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('\n')
      .trim()
  }
  return ''
}

function browserContextTabIds(browserContext?: BrowserContext): number[] {
  // Selected/context tabs provide input, not ownership of their panels.
  return browserContext?.activeTab ? [browserContext.activeTab.id] : []
}

function conversationTabGroup(
  request: ChatRequest,
): ConversationTabGroupPresentation {
  const words = request.message.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
  const task = words.slice(0, 5).join('-').slice(0, 40) || 'task'
  const prefix = request.target.type
  const colorKey =
    request.target.type === 'browseros'
      ? 'browseros'
      : `${request.target.type}:${request.target.agentId}`
  return { title: `${prefix}/${task}`, colorKey }
}

/**
 * Forwards one turn's UI chunks and reports whether it produced anything the
 * user can see. An empty turn is the one case the goal loop must not repeat.
 */
async function forwardTurn(
  stream: ReadableStream<UIMessageChunk>,
  writer: { write(chunk: UIMessageChunk): void },
): Promise<boolean> {
  let produced = false
  for await (const chunk of stream) {
    if (
      chunk.type === 'text-delta' ||
      chunk.type === 'tool-input-start' ||
      chunk.type === 'tool-input-available' ||
      chunk.type === 'tool-output-available'
    ) {
      produced = true
    }
    writer.write(chunk)
  }
  return produced
}
