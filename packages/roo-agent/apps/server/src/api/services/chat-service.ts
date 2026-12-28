/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { isDeepStrictEqual } from 'node:util'
import type { Browser } from '@roo/browser-core/browser'
import {
  type TabOwnership,
  tabOwnershipOf,
} from '@roo/browser-core/core/tab-ownership'
import {
  type BrowserOutputFileAccess,
  createBrowserOutputFileAccess,
} from '@roo/browser-mcp/output-file'
import { AGENT_LIMITS } from '@roo/shared/constants/limits'
import {
  type ChatAccessMode,
  ChatAccessModeSchema,
} from '@roo/shared/schemas/agent'
import type { ChatError } from '@roo/shared/schemas/chat-error'
import {
  createAgentUIStream,
  createUIMessageStream,
  createUIMessageStreamResponse,
  type UIMessage,
  type UIMessageChunk,
} from 'ai'
import { AiSdkAgent, type AiSdkAgentConfig } from '../../agent/ai-sdk-agent'
import {
  attachedDocumentsOf,
  documentFilePart,
  documentFileParts,
  formatAttachmentsForPrompt,
  isVisionImage,
  prepareAttachments,
  scopeDocumentReads,
  withAttachedDocuments,
  withAttachedDocumentsMetadata,
  withoutDocumentFileParts,
} from '../../agent/attachments'
import { streamErrorLog, streamErrorText } from '../../agent/chat-error'
import { computerUseFlavor } from '../../agent/computer-use'
import { formatSentFrom, formatUserMessage } from '../../agent/format-message'
import {
  activeGoal,
  clearGoal,
  continueBlockedGoal,
  finishGoal,
  GOAL_CONTINUE_MESSAGE,
  GOAL_MANUAL_RULE,
  type GoalState,
  getGoal,
  goalOutcomeFromText,
  hydrateGoal,
  pauseGoal,
  pauseStoppedGoal,
  resumeGoal,
  setGoal,
} from '../../agent/goals'
import { canConnectMcpServer } from '../../agent/mcp-builder'
import { McpServerRetry } from '../../agent/mcp-server-retry'
import {
  closeUnfinishedToolParts,
  dropEmptyTextParts,
  filterValidMessages,
  isBlankReply,
  partsOf,
  STOPPED_TOOL_ERROR_TEXT,
  sanitizeMessagesForToolset,
  stripReasoningParts,
  withReadableParts,
} from '../../agent/message-validation'
import { scheduledAgentInstructions } from '../../agent/prompt'
import {
  needsPlainToolCallIds,
  plainEarlierReplies,
} from '../../agent/replayed-history'
import {
  type AgentSession,
  type SessionStore,
  sessionModelConfig,
  sessionPromptConfig,
} from '../../agent/session-store'
import {
  asUnanswered,
  endsWithAssistantReply,
  insertSteerMessages,
  isAnswer,
  isAnswerChunk,
  isUndeliveredSteer,
  LATE_REPLY_METADATA,
  mergeUndeliveredSteers,
  type UnansweredMetadata,
  type UndeliveredReason,
  unansweredReason,
  undeliveredSteerMessage,
  withUndeliveredPromptText,
} from '../../agent/steering'
import { isToolError } from '../../agent/tool-errors'
import type { ResolvedAgentConfig } from '../../agent/types'
import {
  actionCacheRecorder,
  beginScheduledActionCache,
} from '../../lib/action-cache/action-cache-recorder'
import { siteRecipeRecorder } from '../../lib/action-cache/site-recipes'
import {
  AcpAgentPreparationError,
  AcpAgentRuntime,
  AcpAgentSessionBusyError,
  type AcpAgentStreamInput,
} from '../../lib/agents/acp/acp-agent-runtime'
import type { AcpBackgroundReply } from '../../lib/agents/acp/background-replies'
import { agentErrorLog, anyErrorLog } from '../../lib/agents/acp/start-failure'
import type { AcpAgentDefinition } from '../../lib/agents/agent-types'
import type { AcpAgentStore } from '../../lib/agents/storage/acp-agent-store'
import { DbAcpAgentStore } from '../../lib/agents/storage/acp-agent-store'
import {
  type AskUserRequest,
  askUserBroker,
} from '../../lib/ask-user/ask-user-broker'
import { heldTakeoverNote } from '../../lib/ask-user/ask-user-tool'
import { resolveLLMConfig } from '../../lib/clients/llm/config'
import {
  type ConversationStore,
  DbConversationStore,
  type SaveConversationInput,
} from '../../lib/conversations/conversation-store'
import {
  DbRunStateStore,
  EMPTY_RUN_PROGRESS,
  type RunMessage,
  type RunProgress,
  type RunStateRecord,
  type RunStateStore,
  type RunTab,
} from '../../lib/conversations/run-state-store'
import { expandHome } from '../../lib/expand-home'
import {
  incognitoOutputFolder,
  markIncognitoChat,
  removeIncognitoChatFiles,
  unmarkIncognitoChat,
} from '../../lib/incognito-files'
import { logger } from '../../lib/logger'
import { MemoryService } from '../../lib/memory/memory-service'
import { codeApproval } from '../../tools/compute/code-approval'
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
  HydratedChatRequest,
  HydratedRooChatRequest,
  WarmChatRequest,
} from '../types'
import { resolveBrowserContextPageIds } from '../utils/resolve-browser-context-page-ids'
import {
  accessModeChangedMessage,
  answerForFullAccess,
  narrowerAccessMode,
  StepBoundary,
} from './access-mode-change'
import { shouldPersist } from './chat-persistence-mode'
import {
  describeMcpChange,
  describeWorkspaceChange,
} from './chat-service.helpers'
import {
  contextOverflow,
  RESUME_AFTER_SHORTENING_MESSAGE,
  shorterWindow,
  stillTooLong,
} from './context-overflow'
import {
  historyOwner,
  ownMessages,
  savedBy,
  withoutSavedBy,
  withSavedBy,
} from './conversation-owners'
import {
  ConversationRunAlreadyActiveError,
  type ConversationRunSnapshot,
  ConversationRuns,
  type ConversationTabGroupPresentation,
  noticeMessage,
  noticesIn,
  type QueuedSteer,
  type RunNotice,
  type StartConversationRunInput,
  type SteerChannel,
  withNotices,
} from './conversation-runs'
import { withEarlierChat } from './earlier-chat'
import { deliverLeftoverMessages } from './follow-up-delivery'
import { withoutHalfReply } from './half-reply'
import { conversationOwnerId, grantedTabIds } from './mcp/tab-caller'
import {
  type OutageClock,
  type PassingFailure,
  ProviderOutage,
  passingAgentFailure,
  passingFailure,
} from './provider-outage'
import { EMPTY_REPLY_NOTICE } from './reply-notice'
import {
  continueMessage,
  countTurnMessages,
  handOverMessage,
  holdsRequest,
  isReply,
  isServerNote,
  lastTurnOpener,
  markCutOff,
  planRetry,
  requestIn,
  restOfTurn,
  type TakesOverMetadata,
  type TellsMetadata,
  toldInHandOver,
  toldInNote,
  typedText,
  workOfOthers,
} from './retried-message'
import {
  type AbandonReason,
  type AccessModeChangedMetadata,
  browserContextForResume,
  checkpointSteps,
  type GoalContinuedMetadata,
  type InternalNoteMetadata,
  matchSavedTab,
  planRunRecovery,
  type RunResumedMetadata,
  requestInHistory,
  requestInProgress,
  resumeAfterRestartMessage,
  resumesInARow,
  runAbandonedMessage,
  STORED_ATTACHMENT_NAMES_KEY,
  STORED_CUSTOM_MCP_NAMES_KEY,
  STORED_HAND_OVER_KEY,
  STORED_SELECTED_TEXT_KEY,
  sanitizeRunRequest,
  storedAttachmentNames,
  storedCustomMcpServerNames,
  storedHadSelectedText,
  storedHandOver,
  type TurnContinuedMetadata,
} from './run-recovery'
import {
  chainTurnStreams,
  followUpRequest,
  movedTo,
  RESUME_AFTER_ERROR_MESSAGE,
  refreshBrowserContext,
  resumeUnfinishedMessage,
  SILENT_AFTER_STEPS_NOTICE,
  type TurnOutcome,
  UNFINISHED_REPLY_RETRIES,
} from './turn-chain'
import { noteLegacyChatMode } from './unified-mode'

type ChatConversationStore = Pick<
  ConversationStore,
  'get' | 'save' | 'getAccessMode' | 'setAccessMode'
>

/** Said when a goal turn got nothing back, so the banner change is explained. */
export const EMPTY_GOAL_REPLY_NOTICE =
  'The goal was paused because the model returned an empty reply. Press Resume to go on.'

type AcpRuntimePort = Pick<
  AcpAgentRuntime,
  'stream' | 'close' | 'warm' | 'endAfterStop' | 'discard'
> & {
  subscribeBackgroundReplies?: (
    listener: (reply: AcpBackgroundReply) => void,
  ) => () => void
}

export interface ChatServiceDeps {
  sessionStore: SessionStore
  klavis?: KlavisService
  browser: Browser
  browserMcp: Pick<BrowserMcpModule, 'createLease'> &
    Partial<
      Pick<
        BrowserMcpModule,
        | 'noteRunEnded'
        | 'forgetDownloads'
        | 'askAboutDownloadsAgain'
        | 'tellAboutCutOffDownloads'
      >
    >
  rooId?: string
  aiSdkDevtoolsEnabled?: boolean
  serverPort: number
  resourcesDir?: string | null
  activity?: ServerActivity
  acpAgentStore?: Pick<AcpAgentStore, 'get'>
  acpRuntime?: AcpRuntimePort
  conversationStore?: ChatConversationStore
  conversationRuns?: ConversationRuns
  /** Injectable so chat tests do not need a database or a model. */
  memory?: Pick<MemoryService, 'retrieve' | 'learn'>
  /** Durable run records for resume after a restart (run-recovery.ts). */
  runStates?: RunStateStore
  /** Puts what Roo itself says into the result of the scheduled run. */
  tellScheduledRun?: (conversationId: string, markdown: string) => void
  /** How long the run of a late answer stays; see lateReplyStream. */
  lateReplyViewMs?: number
  /** Replaced in tests, so that waiting for a provider takes no time. */
  outageClock?: OutageClock
}

const LATE_REPLY_VIEW_MS = 2_000

/** Publishes a run's transcript; see StartConversationRunInput. */
type UpdateMessages = Parameters<StartConversationRunInput['createStream']>[2]

/** Carries a resumed run's history across the restart. */
interface RunResumption {
  resumeCount: number
  startedAt: number
  userRequest: string
  /** The id the user's message had, which the resumed turn's note has not. */
  requestId?: string
  /** Saved state and the tabs the run owns again after the restart. */
  progress: RunProgress
  /** Custom MCP servers the run had, by name; their URLs are not stored. */
  customMcpServerNames: string[]
  /** Files attached to the original request, by name; their contents are not stored. */
  droppedAttachments?: string[]
  /** Whether the original request had selected page text, which is not stored. */
  hadSelectedText?: boolean
  /** What the run was told about another agent's work. */
  handOver?: string
}

/**
 * A user message the server wrote for a turn (the note that resumes a run
 * after a restart or continues one after a provider error), not the user.
 */
interface InternalNote {
  metadata: InternalNoteMetadata & TellsMetadata
  /** What the user actually asked, for memory instead of the note. */
  userText: string
}

/** Turns a stored run request back into one the service can run. */
export type RunRequestHydrator = (
  stored: Record<string, unknown>,
) => Promise<
  | { ok: true; request: HydratedChatRequest }
  | { ok: false; reason: AbandonReason }
>

export interface RunRecoveryResult {
  resumed: string[]
  abandoned: { conversationId: string; reason: AbandonReason }[]
  /** Runs dropped because their conversation was deleted. */
  discarded: string[]
}

export class ChatService {
  private acpAgentStore: Pick<AcpAgentStore, 'get'> | undefined
  private acpRuntime: AcpRuntimePort | undefined
  private backgroundRepliesAttached = false
  private readonly acpMessages = new Map<string, UIMessage[]>()
  /**
   * By agent and conversation: what a late answer of that agent is shown and
   * saved with. `shown` characters of answer `replyId` were shown already, and
   * message `messageId` holds those from `from` on.
   */
  private readonly lateReplies = new Map<
    string,
    {
      request: AcpChatRequest
      savedAs: Omit<SaveConversationInput, 'messages'>
      replyId?: string
      messageId: string
      from: number
      shown: number
    }
  >()
  /** Ends the run that shows a late answer; settles once it is over. */
  private readonly lateReplyViews = new Map<string, () => Promise<void>>()
  private readonly notedMissingCustomApps = new Map<string, Set<string>>()
  /** Every agent started in a conversation; each keeps its own process. */
  private readonly acpConversationAgents = new Map<string, Set<string>>()
  private readonly acpToolLeases = new Map<
    string,
    {
      lease: BrowserToolLease
      outputFileAccess: BrowserOutputFileAccess
    }
  >()
  /** The background page of each scheduled agent run, by conversation. */
  private readonly acpScheduledPages = new Map<
    string,
    { pageId?: number; browserContext?: BrowserContext }
  >()
  private conversationStore: ChatConversationStore | undefined
  private readonly conversationRuns: ConversationRuns
  private memoryService: Pick<MemoryService, 'retrieve' | 'learn'> | undefined
  private runStates: RunStateStore | undefined
  /**
   * Requests whose message is an internal note. Keyed by the request object,
   * so a retry that re-runs the same request keeps the note's metadata.
   */
  private readonly internalNotes = new WeakMap<
    HydratedChatRequest,
    InternalNote
  >()
  /** What a request's client sent along of a chat that is saved nowhere. */
  private readonly clientHistories = new WeakMap<
    HydratedChatRequest,
    UIMessage[]
  >()
  /** Id of the message a request goes on from (TakesOverMetadata). */
  private readonly takesOver = new WeakMap<HydratedChatRequest, string>()
  /**
   * Requests of turns the server started itself. Their message is a queued
   * instruction or a goal reminder, not the text of a scheduled task.
   */
  private readonly followUps = new WeakSet<HydratedChatRequest>()
  /** Set while the questions put to the user are followed (noteSignIns). */
  private stopNotingSignIns: (() => void) | undefined
  /** Set once the startup resume has handled the interrupted runs. */
  private recoveryDone = false
  /**
   * Runs a restart can resume, by conversation, with the progress last written.
   * An incognito run has no entry, so nothing about it is written.
   */
  private readonly recordedRuns = new Map<
    string,
    {
      runId: string
      progress: RunProgress
      steps?: number
      /** Tabs the user was asked to do a step in, such as signing in. */
      signIns: Set<number>
      /** What the user added to the run and the agent was given. */
      delivered: RunMessage[]
    }
  >()

  constructor(private deps: ChatServiceDeps) {
    this.acpAgentStore = deps.acpAgentStore
    this.acpRuntime = deps.acpRuntime
    this.conversationStore = deps.conversationStore
    this.runStates = deps.runStates
    this.conversationRuns =
      deps.conversationRuns ?? new ConversationRuns({ activity: deps.activity })
  }

  /**
   * Instructions a stopped or failed run never delivered, per conversation.
   * They are already in the history, but a stopped turn's own onFinish can
   * still rewrite that history afterwards, so they are re-merged there and
   * kept until the next turn has picked them up.
   */
  private readonly undeliveredSteers = new Map<string, UIMessage[]>()
  /** Requests whose message was new, so what has its id is that message. */
  private readonly newRequests = new WeakSet<HydratedChatRequest>()
  /** Turns that go on with a goal: nobody typed their message. */
  private readonly goalTurns = new WeakSet<HydratedChatRequest>()
  /** By conversation, the tab the user last wrote from while its run went on. */
  private readonly sentFrom = new Map<string, BrowserContext>()
  /** What the agent reads of messages typed during a run: also their tabs. */
  private readonly toldMessages = new WeakMap<HydratedChatRequest, string>()
  /** Chats whose model took less than its settings say, and how much. */
  private readonly contextWindows = new Map<string, ModelWindow>()
  /** What the latest run of a chat knows about its provider not answering. */
  private readonly outages = new Map<string, ProviderOutage>()
  /** Goal-loop turns with a queued user message: tell the agent to go on too. */
  private readonly goalContinuations = new WeakSet<HydratedChatRequest>()
  /** What an agent that took over from another one was told, for a restart. */
  private readonly handOvers = new WeakMap<HydratedChatRequest, string>()
  /** Chats the user deleted; a late save must not bring them back. */
  private readonly deletedConversations = new Set<string>()
  /** The agent each conversation was last read or saved for. */
  private readonly historyOwners = new Map<string, string>()
  /**
   * What was saved in a conversation before the agent working in it now took
   * over. An agent keeps only its own messages in memory; saving replaces the
   * whole row, so these are put back around them.
   */
  private readonly sharedHistory = new Map<string, UIMessage[]>()
  /** Saved messages that Try again took out, until a save without them. */
  private readonly removedMessages = new Map<string, ReadonlySet<string>>()
  /** What each conversation's latest run went to, for a view that joins it. */
  private readonly runTargets = new Map<string, ChatRequest['target']>()
  /** Conversations whose turn in progress has begun its answer. */
  private readonly answering = new Set<string>()
  /** Conversations whose last turn has not come to its own end. */
  private readonly unfinishedTurns = new Set<string>()
  /** By conversation, the turn that was stopped before it wrote its reply. */
  private readonly cutOffTurns = new Map<string, string>()
  /** Marked messages of a stopped turn, which may still write its history. */
  private readonly stoppedMessages = new Map<string, UIMessage[]>()
  /** The save of each conversation that was asked for last. */
  private readonly latestSaves = new Map<string, symbol>()
  /** What a failed save held, until a later save has it, for another agent. */
  private readonly unsaved = new Map<
    string,
    { owner: string; messages: UIMessage[] }
  >()
  /**
   * Conversations with an interrupted run that the start had to leave alone;
   * undefined when it could not even read which there are.
   */
  private leftRuns: Set<string> | undefined = new Set()
  /** Conversations whose record of an interrupted run may be replaced. */
  private readonly settledRecords = new Set<string>()
  /** How each conversation was last saved, without its messages. */
  private readonly savedAs = new Map<
    string,
    Omit<SaveConversationInput, 'messages'>
  >()
  /** Conversations whose latest run came from an incognito window. */
  private readonly incognitoConversations = new Set<string>()
  /**
   * Conversations that only ever ran in an incognito window, with the open
   * tabs they were used in. Their files go with the last of these tabs.
   */
  private readonly incognitoTabs = new Map<string, Set<number>>()
  /** Id of the user message that opened the current ACP turn. */
  private readonly acpTurnStarts = new Map<string, string>()
  /** Goals paused because their run failed: Try again goes on with them. */
  private readonly failedGoals = new WeakSet<GoalState>()
  /** The goal the current ACP turn was given in its prompt, if any. */
  private readonly acpTurnGoals = new Map<string, GoalState>()
  /**
   * The access mode of each conversation this process has worked in. Only a
   * pick (setAccessMode) widens it; a message or a resumed run keeps it or
   * narrows it, because what they carry may be older than the last pick.
   * Every turn reads it here, so queued messages, goals and retries never run
   * in an outdated mode. It is the only copy for an incognito conversation.
   */
  private readonly accessModes = new Map<string, ChatAccessMode>()
  /**
   * Conversations whose saved mode could not be read, with the mode their last
   * message brought. Until it is read, or the user picks one, `accessModes`
   * holds at most a strict stand-in, which is never saved as the chat's own.
   */
  private readonly unreadModes = new Map<string, ChatAccessMode | undefined>()
  /** Moves a live run into a changed access mode (createTurnStream). */
  private readonly accessModeChanges = new Map<string, () => void>()

  async processMessage(
    request: HydratedChatRequest,
    _requestAbortSignal: AbortSignal,
  ): Promise<Response> {
    // A goal is per conversation and outlives the process, so it is loaded
    // before the turn decides whether to run a goal loop.
    await hydrateGoal(request.conversationId)
    const savedMode = await this.savedAccessMode(request.conversationId)

    const finishedRunId = this.finishedRunOf(request)
    if (finishedRunId) {
      return createUIMessageStreamResponse({
        stream: this.conversationRuns.subscribe(
          request.conversationId,
          finishedRunId,
        ),
      })
    }

    // Nothing works in a run that only shows a late answer.
    await this.lateReplyViews.get(request.conversationId)?.()

    try {
      // The goal change rides on this turn, so it applies only once the run
      // is admitted: a request refused with 409 must leave the goal alone.
      await this.startRun(request, () => {
        this.settleFailedGoal(request)
        if (request.goal === undefined) {
          continueBlockedGoal(request.conversationId)
        }
        applyRequestGoal(request)
        this.admitAccessMode(request, savedMode)
      })
      if (!request.isScheduledTask) {
        this.keepHandedTabs(request.conversationId, request.browserContext)
      }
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
   * ordinary send. A queued message never stops the run: the model path folds
   * it into the next model step, and an ACP run, whose CLI cannot take input
   * mid-turn, sends it as the next turn of the same run. Until then it stays
   * queued, so the user can still edit or cancel it.
   */
  async steer(conversationId: string, message: string): Promise<boolean> {
    return this.conversationRuns.steer(conversationId, message)
  }

  /**
   * The run that already did all that Try again asks for. The client may only
   * have lost the connection: it is shown the replies, and nothing runs again.
   */
  private finishedRunOf(request: HydratedChatRequest): string | undefined {
    if (!request.retry || request.messageId === undefined) return undefined
    const last = this.conversationRuns.getSnapshot(request.conversationId)
    return last?.status === 'completed' &&
      planRetry(last.messages, request).kind === 'answered'
      ? last.runId
      : undefined
  }

  /**
   * What a run shows until its first turn is prepared. A chat that already has
   * the message must not look empty while Try again gets ready.
   */
  private knownMessages(request: HydratedChatRequest): UIMessage[] {
    const { conversationId, messageId, retry } = request
    if (!retry || messageId === undefined) return []
    const messages =
      this.conversationRuns.getSnapshot(conversationId)?.messages ?? []
    return messages.some((message) => holdsRequest(message, messageId))
      ? messages
      : []
  }

  /**
   * The mode a conversation's next step runs in: null when it has none saved
   * (a chat from an older version), undefined when the conversation is unknown
   * here, and UNREADABLE_MODE when what is saved could not be read.
   */
  async getAccessMode(conversationId: string): Promise<SavedAccessMode> {
    const known = this.ownAccessMode(conversationId)
    if (known) return known
    const saved = await this.savedAccessMode(conversationId)
    // Picked, or brought by a message, meanwhile.
    const newer = this.ownAccessMode(conversationId)
    if (newer) return newer
    if (saved !== UNREADABLE_MODE) {
      this.dropStandIn(conversationId)
    } else if (!this.unreadModes.has(conversationId)) {
      this.unreadModes.set(conversationId, undefined)
    }
    return saved
  }

  /** The mode this process knows a conversation to have, not a stand-in. */
  private ownAccessMode(conversationId: string): ChatAccessMode | undefined {
    return this.unreadModes.has(conversationId)
      ? undefined
      : this.accessModes.get(conversationId)
  }

  /** Forgets a stand-in once the mode can be read, unless a run works in it. */
  private dropStandIn(conversationId: string): void {
    if (
      !this.unreadModes.has(conversationId) ||
      this.conversationRuns.getSnapshot(conversationId)?.status === 'running'
    ) {
      return
    }
    this.unreadModes.delete(conversationId)
    this.accessModes.delete(conversationId)
  }

  /**
   * The mode on disk, for a conversation this process has not worked in yet.
   * A run that a restart interrupted has its own record of it, which is all
   * there is until its first step is saved; the narrower one counts, so both
   * have to be read.
   */
  private async savedAccessMode(
    conversationId: string,
  ): Promise<SavedAccessMode> {
    const read = async <T>(from: () => Promise<T>) => {
      try {
        return await from()
      } catch (error) {
        logger.warn('Failed to read an access mode', {
          conversationId,
          error: error instanceof Error ? error.message : String(error),
        })
        return UNREADABLE_MODE
      }
    }
    const saved = await read(() =>
      this.getConversationStore().getAccessMode(conversationId),
    )
    const record = await read(() => this.getRunStates().get(conversationId))
    if (saved === UNREADABLE_MODE || record === UNREADABLE_MODE) {
      return UNREADABLE_MODE
    }
    const interrupted = recordedAccessMode(record)
    return saved && interrupted
      ? narrowerAccessMode(saved, interrupted)
      : (interrupted ?? saved)
  }

  /** Settles the mode of the run a message starts, and saves it at once. */
  private admitAccessMode(
    request: HydratedChatRequest,
    savedMode: SavedAccessMode,
  ): void {
    const { conversationId } = request
    const sent = request.accessMode ?? 'full'
    const wasUnread = this.unreadModes.has(conversationId)
    // Read again: a pick may have arrived since `savedMode` was read.
    const known = this.ownAccessMode(conversationId) ?? savedMode
    // A scheduled run is a chat of its own, with no earlier mode to respect,
    // and nobody is there to be asked.
    if (known === UNREADABLE_MODE && !request.isScheduledTask) {
      this.standInForMode(conversationId, sent)
      return
    }
    const own = known === UNREADABLE_MODE ? undefined : known
    const mode = own ? narrowerAccessMode(own, sent) : sent
    this.accessModes.set(conversationId, mode)
    if (wasUnread && own && mode !== own) {
      // The view could not read the mode either, so what it sent may be a
      // guess: the run keeps to it, the chat keeps its own.
      this.unreadModes.set(conversationId, sent)
      return
    }
    this.unreadModes.delete(conversationId)
    if (mode === savedMode || !shouldPersist(request)) return
    // Not left to the run's first save: a run that ends before it would leave
    // the chat with the wider mode it had.
    void Promise.resolve()
      .then(() =>
        this.getConversationStore().setAccessMode(conversationId, mode),
      )
      .catch((error) =>
        logger.warn('Failed to save an access mode', {
          conversationId,
          error: error instanceof Error ? error.message : String(error),
        }),
      )
  }

  /** Has a conversation ask before it acts while its mode is not known. */
  private standInForMode(
    conversationId: string,
    sent: ChatAccessMode | undefined,
  ): void {
    this.unreadModes.set(conversationId, sent)
    this.accessModes.set(conversationId, 'manual')
  }

  /**
   * The user picked a conversation's access mode. A live run goes on in it
   * from its next step. False when the conversation is unknown (nothing was
   * sent yet); its first message then brings the mode.
   */
  async setAccessMode(
    conversationId: string,
    accessMode: ChatAccessMode,
  ): Promise<boolean> {
    const current = this.accessModes.get(conversationId)
    // Before any write, so a slow or failing disk cannot delay the change, and
    // a run being resumed right now starts in it.
    this.accessModes.set(conversationId, accessMode)
    this.unreadModes.delete(conversationId)
    // The tool call under way finishes in the turn it began in, so it hears of
    // the change through its lease.
    for (const lease of [
      this.deps.sessionStore.get(conversationId)?.browserToolLease,
      this.acpToolLeases.get(conversationId)?.lease,
    ]) {
      lease?.updateTurn?.({ accessMode })
    }
    if (accessMode !== 'full') {
      this.tabOwnership()?.endFullAccess(conversationOwnerId(conversationId))
    }
    // What the pages of the run download follows it at once as well.
    this.conversationRuns.setAccessMode(conversationId, accessMode)
    if (current && current !== accessMode) {
      this.accessModeChanges.get(conversationId)?.()
      // After the change is noted: the answer ends the step it waits for.
      if (accessMode === 'full') {
        codeApproval.allowForFullAccess(conversationId)
        answerForFullAccess(askUserBroker, conversationId)
      }
    }
    // For a run that a restart interrupts, or already has.
    const resumable = await this.getRunStates().setAccessMode(
      conversationId,
      accessMode,
    )
    const saved = await this.getConversationStore().setAccessMode(
      conversationId,
      accessMode,
    )
    if (saved || resumable || current) return true
    if (!this.conversationRuns.getSnapshot(conversationId)) {
      this.accessModes.delete(conversationId)
    }
    return false
  }

  private async startRun(
    request: HydratedChatRequest,
    onAdmitted?: () => void,
    resumption?: RunResumption,
  ): Promise<void> {
    const isAcp =
      request.target.type === 'claude' ||
      request.target.type === 'codex' ||
      request.target.type === 'custom'
    let publish: ((messages: UIMessage[]) => boolean) | undefined
    let admittedRunId: string | undefined
    // Id of the message that opened the turn in flight.
    let openedBy: string | undefined
    // The same of its first turn.
    let begunBy: string | undefined
    let isAccepted = false
    // The agent has the message of the run's first turn.
    let isStarted = false
    // A resumed run is named after what the user asked, not the resume note.
    const userRequest = resumption?.userRequest ?? request.message

    await this.conversationRuns.start({
      conversationId: request.conversationId,
      messages: this.knownMessages(request),
      // A resumed run is routed back to the tabs whose panel showed it (still
      // on the same page), so those panels keep following it. Routing never
      // opens a panel or pulls a tab forward.
      panelTabIds: resumption
        ? (resumption.progress.panelTabs ?? []).map((tab) => tab.id)
        : browserContextTabIds(request.browserContext),
      panelsVisible: !request.isScheduledTask,
      accessMode: request.accessMode,
      saved: shouldPersist(request),
      onNotice: this.scheduledRunNotice(request),
      tabGroup: request.isScheduledTask
        ? undefined
        : conversationTabGroup({ ...request, message: userRequest }),
      // No steer consumer is registered. acpx has no mid-turn injection: its
      // "steer" mode queues a full extra turn behind the active one, outside
      // this run's abort signal. Queued messages are taken between turns, or
      // right away when the user asks to "steer now", which cuts the current
      // turn short (createTurnStream registers that interrupter).
      createStream: async (abortSignal, runId, updateMessages, steer) => {
        const publishTranscript: UpdateMessages = (messages, opensTurn) => {
          if (opensTurn) {
            openedBy = messages.at(-1)?.id
            begunBy ??= openedBy
          }
          return updateMessages(
            this.fullTranscript(request.conversationId, messages),
            opensTurn,
          )
        }
        publish = publishTranscript
        this.runTargets.set(request.conversationId, request.target)
        // A scheduled run is not saved as a chat either, but may become one.
        if (!request.isScheduledTask && !shouldPersist(request))
          this.incognitoConversations.add(request.conversationId)
        else this.incognitoConversations.delete(request.conversationId)
        admittedRunId = runId
        onAdmitted?.()
        // The chat's own mode, also for what pages of an earlier run download
        // before the first turn begins.
        this.conversationRuns.setAccessMode(
          request.conversationId,
          this.modeAfterRun(request.conversationId),
        )
        this.deletedConversations.delete(request.conversationId)
        this.stoppedMessages.delete(request.conversationId)
        this.cutOffTurns.delete(request.conversationId)
        await this.noteIncognitoChat(request)
        this.sentFrom.delete(request.conversationId)
        await this.keepInterruptedRun(request, resumption)
        const asked = await this.resolveRetry(request, isAcp)
        // A follow-up or resumed run brings the mode of the request it goes on
        // from; what is recorded for a restart is the mode it runs in.
        request.accessMode =
          this.accessModes.get(request.conversationId) ?? request.accessMode
        if (abortSignal.aborted) {
          // Stopped while the chat was read. The run is over, so it must not be
          // recorded any more: a restart would do what the user stopped.
          if (this.isTyped(request)) {
            await this.keepUnstartedMessage(
              request,
              isAcp,
              publishTranscript,
              true,
            )
          }
          abortSignal.throwIfAborted()
        }
        // Recorded before any model work, so a restart from here on finds it.
        this.beginRunState(request, isAcp, runId, asked, resumption)
        isAccepted = true
        await this.saveSentMessage(request, isAcp, publishTranscript)
        // What a playbook or scheduled task does is recorded per request. A
        // resumed run saw only the end of its task, so it records nothing.
        if (!resumption) actionCacheRecorder.start(request.conversationId)
        // An ordinary chat run learns site recipes, native and ACP alike
        // (lib/action-cache/site-recipes.ts); a scheduled run has its own
        // cache, and an incognito or memory-off run keeps nothing.
        if (!request.isScheduledTask && this.shouldUseMemory(request)) {
          siteRecipeRecorder.begin(
            request.conversationId,
            resumption?.userRequest ?? asked.text,
          )
        }
        try {
          const stream = await this.createTurnStream(
            request,
            isAcp,
            abortSignal,
            publishTranscript,
            steer,
          )
          isStarted = true
          return stream
        } finally {
          // Stop does not wait for the setup, which may still have opened a
          // page or started the agent after the run was settled.
          if (abortSignal.aborted) this.endScheduledAgentRun(request)
        }
      },
      // On disk before the sender is told that it was accepted.
      onQueueChange: () => this.recordRunMessages(request.conversationId),
      // A message queued too late for the run's last turn starts a follow-up
      // run when the run ended on its own. A stop or a failure must not
      // restart the agent, so those messages are kept in the history, marked
      // as never delivered, instead of being dropped.
      onSettled: (status, leftovers, entries) => {
        const finishRunState = () => {
          if (admittedRunId) {
            this.finishRunState(request.conversationId, admittedRunId)
          }
        }
        // What starts a follow-up run stays recorded until that run is.
        const followsUp = status === 'completed' && leftovers.length > 0
        if (!followsUp) finishRunState()
        if (status === 'failed') this.pauseFailedGoal(request.conversationId)
        this.finishRecording(request.conversationId, status === 'completed')
        this.accessModeChanges.delete(request.conversationId)
        if (status === 'aborted' && 'agentId' in request.target) {
          this.getAcpRuntime().endAfterStop(
            request.target.agentId,
            request.conversationId,
          )
        }
        // Only a run that completed saves what it learned about a site.
        void siteRecipeRecorder
          .finish(request.conversationId, status === 'completed')
          .catch(() => undefined)
        this.settleReply(request, isAcp, status, openedBy, publish)
        // One that could not even start is noted by who resumed it.
        if (status === 'failed' && isStarted && resumption) {
          this.noteFailedResume(request, isAcp, publish)
        }
        // Failed or stopped while the agent was starting.
        const isStopped = status === 'aborted' && !isStarted
        let kept: Promise<void> | undefined
        if (
          (isStopped || (status === 'failed' && openedBy === undefined)) &&
          isAccepted &&
          publish &&
          this.isTyped(request)
        ) {
          kept = this.keepUnstartedMessage(request, isAcp, publish, isStopped)
        } else if (
          status === 'aborted' &&
          isStarted &&
          begunBy &&
          !this.answering.has(request.conversationId)
        ) {
          kept = this.markStoppedBeforeAnswer(request, isAcp, begunBy, publish)
        }
        // Said after the reply was put together, or in a turn without one. A
        // stopped turn that had started still takes its own.
        const notices =
          status === 'aborted' && isStarted
            ? []
            : this.conversationRuns.takeNotices(request.conversationId)
        if (notices.length > 0) {
          const add = () => this.addNotices(request, isAcp, publish, notices)
          if (kept) kept = kept.then(add)
          else add()
        }
        this.noteRunEnded(request, isAcp)
        if (leftovers.length === 0) this.endScheduledAgentRun(request)
        this.deliverLeftovers(request, isAcp, publish, {
          completed: status === 'completed',
          reason: status === 'failed' ? 'failed' : 'stopped',
          leftovers,
          entries,
          kept,
          afterwards: () => {
            if (followsUp) finishRunState()
            this.endScheduledAgentRun(request)
          },
        })
      },
    })
    // The tabs this run was given count as used by it from the start, even
    // when it already had them in an earlier one (tab-ownership.ts, isLive).
    for (const tabId of [
      ...browserContextTabIds(request.browserContext),
      ...(request.browserContext?.selectedTabs ?? []).map((tab) => tab.id),
      ...(resumption?.progress.tabs ?? []).map((tab) => tab.id),
    ]) {
      this.tabOwnership()?.touch(
        tabId,
        conversationOwnerId(request.conversationId),
      )
    }
    this.deps.browserMcp.askAboutDownloadsAgain?.(request.conversationId)
  }

  /**
   * A scheduled run gets a new conversation every time and is never continued,
   * so nothing of a finished one is kept. Without this each run left its agent
   * process running until those pushed out the user's own chats.
   */
  private endScheduledAgentRun(request: HydratedChatRequest): void {
    const { conversationId, target } = request
    if (!request.isScheduledTask || !('agentId' in target)) return
    // A message sent to the run too late for its last turn started another.
    if (
      this.conversationRuns.getSnapshot(conversationId)?.status === 'running'
    ) {
      return
    }
    const pageId = this.acpScheduledPages.get(conversationId)?.pageId
    this.acpScheduledPages.delete(conversationId)
    if (pageId !== undefined) this.closeScheduledPage(pageId, conversationId)
    this.sentFrom.delete(conversationId)
    this.undeliveredSteers.delete(conversationId)
    this.acpTurnStarts.delete(conversationId)
    this.acpTurnGoals.delete(conversationId)
    this.acpConversationAgents.delete(conversationId)
    this.acpMessages.delete(`${target.agentId}:${conversationId}`)
    this.acpToolLeases.get(conversationId)?.lease.revoke()
    this.acpToolLeases.delete(conversationId)
    void this.getAcpRuntime()
      .discard(target.agentId, conversationId)
      .catch((error) => {
        logger.warn('Failed to end the agent session of a scheduled run', {
          conversationId,
          ...agentErrorLog(error),
        })
      })
  }

  private deliverLeftovers(
    request: HydratedChatRequest,
    isAcp: boolean,
    publish: ((messages: UIMessage[]) => boolean) | undefined,
    settled: {
      completed: boolean
      reason: UndeliveredReason
      leftovers: string[]
      entries: QueuedSteer[]
      /** A save of the run's own end that is still going on. */
      kept?: Promise<void>
      /** Once the messages are with a follow-up run, or kept. */
      afterwards?: () => void
    },
  ): void {
    const { completed, reason, leftovers, entries, kept, afterwards } = settled
    if (leftovers.length === 0) return
    void deliverLeftoverMessages({
      completed,
      reason,
      startFollowUp: () => this.startFollowUp(request, isAcp, entries),
      queueOnLiveRun: () =>
        entries.every(
          ({ text, browserContext }) =>
            this.conversationRuns.enqueueSteer(
              request.conversationId,
              text,
              undefined,
              browserContext,
            ) !== undefined,
        ),
      keepUndelivered: async (undeliveredReason) => {
        // One after the other: each save starts from what is saved.
        await kept
        this.keepUndeliveredSteers(
          request,
          isAcp,
          entries,
          publish,
          undeliveredReason,
        )
      },
      warn: (error) =>
        logger.warn('Follow-up turn failed to start', {
          conversationId: request.conversationId,
          ...anyErrorLog(error),
        }),
    }).finally(() => afterwards?.())
  }

  /** Has a download that a page starts only now asked about or reported. */
  private noteRunEnded(request: HydratedChatRequest, isAcp: boolean): void {
    const { conversationId } = request
    this.deps.browserMcp.noteRunEnded?.(conversationId, {
      accessMode: () => this.modeAfterRun(conversationId),
      reopen: (work) => this.runWithoutModel(request, isAcp, work),
      tellTask: this.scheduledRunNotice(request),
    })
  }

  /** Undefined for a chat, whose own history keeps what Roo says. */
  private scheduledRunNotice({
    conversationId,
    isScheduledTask,
  }: HydratedChatRequest): ((markdown: string) => void) | undefined {
    if (!isScheduledTask) return undefined
    return (markdown) => this.deps.tellScheduledRun?.(conversationId, markdown)
  }

  /** The mode the user has picked last, also when no run is going on. */
  private modeAfterRun(conversationId: string): ChatAccessMode {
    return (
      this.accessModes.get(conversationId) ??
      this.conversationRuns.latestRun(conversationId)?.accessMode ??
      'auto'
    )
  }

  /**
   * A run in which Roo itself asks or says something after the agent has
   * finished, so that the side panel, the phone and Stop treat it like any
   * other. What it says joins the last reply. False when it could not start.
   */
  private async runWithoutModel(
    request: HydratedChatRequest,
    isAcp: boolean,
    work: () => Promise<void>,
  ): Promise<boolean> {
    const { conversationId } = request
    const known = this.conversationRuns.getSnapshot(conversationId)
    // Deleted meanwhile: there is no chat to say it in.
    if (!known) return false
    let publish: ((messages: UIMessage[]) => boolean) | undefined
    const finished = Promise.withResolvers<boolean>()
    try {
      await this.conversationRuns.start({
        conversationId,
        messages: known.messages,
        panelsVisible: !request.isScheduledTask,
        accessMode: this.modeAfterRun(conversationId),
        saved: shouldPersist(request),
        onNotice: this.scheduledRunNotice(request),
        createStream: async (_signal, _runId, updateMessages) => {
          // Only once what other agents saved here is read: the panel would
          // lose their messages otherwise.
          const isRead = await insist(() =>
            this.ownHistory(request, isAcp),
          ).then(
            () => true,
            () => false,
          )
          if (isRead) {
            publish = (messages) =>
              updateMessages(this.fullTranscript(conversationId, messages))
          }
          return aroundWork(work)
        },
        onSettled: (status, leftovers, entries) => {
          const notices = this.conversationRuns.takeNotices(conversationId)
          if (notices.length > 0) {
            this.addNotices(request, isAcp, publish, notices)
          }
          // The run's own end left the agent alone while this one was open.
          if (leftovers.length === 0) this.endScheduledAgentRun(request)
          this.deliverLeftovers(request, isAcp, publish, {
            completed: status === 'completed',
            reason: status === 'failed' ? 'failed' : 'stopped',
            leftovers,
            entries,
            afterwards: () => this.endScheduledAgentRun(request),
          })
          finished.resolve(status !== 'failed')
        },
      })
    } catch (error) {
      if (error instanceof ConversationRunAlreadyActiveError) return false
      throw error
    }
    return await finished.promise
  }

  /**
   * Shows what an ACP agent said after its turn, for example once a background
   * task has finished, as a new message. It comes in a short run of its own, so
   * that open views show it at once. An answer that grew comes again whole.
   */
  private async showLateReply(reply: AcpBackgroundReply): Promise<void> {
    const { conversationId, text } = reply
    const historyKey = `${reply.agentId}:${conversationId}`
    const history = this.acpMessages.get(historyKey)
    const late = this.lateReplies.get(historyKey)
    if (!history || !late || this.deletedConversations.has(conversationId)) {
      return
    }
    if (late.replyId !== reply.replyId) {
      late.replyId = reply.replyId
      late.messageId = crypto.randomUUID()
      late.from = 0
      late.shown = 0
    }
    // The next message is being answered already: that reply takes the rest.
    const rest = text.slice(late.shown).trim()
    if (!rest) return
    if (this.conversationRuns.activeRun(conversationId)?.tellUser(rest)) {
      late.messageId = crypto.randomUUID()
      late.from = text.length
      late.shown = text.length
      return
    }
    late.shown = text.length
    const { request, savedAs, messageId } = late
    const before = history.filter((message) => message.id !== messageId)
    const own = text.slice(late.from).trim()
    history.splice(0, history.length, ...before, {
      id: messageId,
      role: 'assistant',
      parts: [{ type: 'text', text: own }],
      metadata: LATE_REPLY_METADATA,
    })
    const known = this.conversationRuns.getSnapshot(conversationId)
    let publish: ((messages: UIMessage[]) => boolean) | undefined
    const settled = Promise.withResolvers<void>()
    try {
      await this.conversationRuns.start({
        conversationId,
        messages: known?.messages.length ? known.messages : before,
        accessMode: this.modeAfterRun(conversationId),
        saved: shouldPersist(request),
        createStream: async (_signal, _runId, updateMessages) => {
          // Only once what other agents saved here is read: the panel would
          // lose their messages otherwise.
          const isRead = await insist(() =>
            this.ownHistory(request, true),
          ).then(
            () => true,
            () => false,
          )
          if (isRead) {
            publish = (messages) =>
              updateMessages(this.fullTranscript(conversationId, messages))
            updateMessages(this.fullTranscript(conversationId, before), true)
            publish(history)
          }
          return lateReplyStream(
            messageId,
            own,
            this.deps.lateReplyViewMs ?? LATE_REPLY_VIEW_MS,
            (end) =>
              this.lateReplyViews.set(conversationId, () => {
                this.lateReplyViews.delete(conversationId)
                end()
                return settled.promise
              }),
          )
        },
        onSettled: (status, leftovers, entries) => {
          this.lateReplyViews.delete(conversationId)
          settled.resolve()
          if (status === 'aborted') {
            this.getAcpRuntime().endAfterStop(reply.agentId, conversationId)
          }
          const notices = this.conversationRuns.takeNotices(conversationId)
          if (notices.length > 0) {
            this.addNotices(request, true, publish, notices)
          }
          this.deliverLeftovers(request, true, publish, {
            completed: status === 'completed',
            reason: status === 'failed' ? 'failed' : 'stopped',
            leftovers,
            entries,
          })
        },
      })
    } catch (error) {
      // A run that is being stopped shows it with the rest of the chat.
      if (!(error instanceof ConversationRunAlreadyActiveError)) {
        logger.warn('Failed to show a late ACP reply', {
          conversationId,
          ...anyErrorLog(error),
        })
      }
    }
    if (shouldPersist(request) && this.lateReplies.get(historyKey) === late) {
      await this.persistConversation({ ...savedAs, messages: [...history] })
    }
  }

  /**
   * Tells the user in the chat once when a custom app they switched on could
   * not be connected, so its missing tools are not silent.
   */
  private noteMissingCustomApps(
    request: HydratedChatRequest,
    session: AgentSession,
  ): void {
    const note = this.missingCustomAppsNote(
      request,
      session.agent.missingMcpServers ?? [],
    )
    if (!note) return
    this.conversationRuns.activeRun(request.conversationId)?.tellUser(note)
  }

  /**
   * The same for an agent that connects to the apps itself and does not report
   * the ones it cannot reach. The turn goes on meanwhile and may be over first.
   */
  private async noteUnreachableCustomApps(
    request: HydratedChatRequest,
    abortSignal: AbortSignal,
  ): Promise<void> {
    const { conversationId } = request
    // A turn the server started itself has the apps of the one before it.
    if (this.followUps.has(request)) return
    const missing: string[] = []
    await Promise.all(
      (request.browserContext?.customMcpServers ?? []).map(async ({ url }) => {
        const connects = await canConnectMcpServer(url).catch(() => false)
        if (!connects) missing.push(url)
      }),
    )
    if (abortSignal.aborted || this.deletedConversations.has(conversationId)) {
      return
    }
    const note = this.missingCustomAppsNote(request, missing)
    if (!note) return
    const tell = () =>
      this.conversationRuns.activeRun(conversationId)?.tellUser(note) === true
    if (tell()) return
    const tellTask = this.scheduledRunNotice(request)
    if (tellTask) return tellTask(note)
    const isTold = await this.runWithoutModel(request, true, async () => {
      tell()
    })
    // The user's next message was quicker.
    if (!isTold) tell()
  }

  /** What to say about custom apps the user was not told about yet. */
  private missingCustomAppsNote(
    request: HydratedChatRequest,
    missingUrls: readonly string[],
  ): string | undefined {
    const custom = request.browserContext?.customMcpServers ?? []
    if (custom.length === 0) return undefined
    const missing = new Set(missingUrls)
    const noted =
      this.notedMissingCustomApps.get(request.conversationId) ?? new Set()
    for (const url of [...noted]) {
      if (!missing.has(url)) noted.delete(url)
    }
    const fresh = custom.filter(
      (server) => missing.has(server.url) && !noted.has(server.url),
    )
    if (fresh.length === 0) {
      if (noted.size === 0)
        this.notedMissingCustomApps.delete(request.conversationId)
      return undefined
    }
    for (const server of fresh) noted.add(server.url)
    this.notedMissingCustomApps.set(request.conversationId, noted)
    // Without the address, which can hold a key.
    const names = fresh.map((server) => `“${server.name}”`).join(', ')
    const noun = fresh.length === 1 ? 'Its tools are' : 'Their tools are'
    return `Roo could not connect to the custom app ${names}. ${noun} left out of this chat.`
  }

  /** Adds what Roo said after a run to the chat the run was in. */
  private addNotices(
    request: HydratedChatRequest,
    isAcp: boolean,
    publish: ((messages: UIMessage[]) => boolean) | undefined,
    notices: readonly RunNotice[],
  ): void {
    const isKept = this.amendHistory(request, isAcp, publish, (messages) => {
      const amended = withNotices(messages, notices)
      // A model provider's own replies are known by the object.
      const last = messages.length - 1
      const own = this.deps.sessionStore.get(request.conversationId)?.ownReplies
      if (own?.has(messages[last])) own.add(amended[last])
      return amended
    })
    if (isKept) return
    const note = noticeMessage(notices)
    void this.saveWithoutAgent(request, isAcp, [note], publish)
  }

  private async startFollowUp(
    request: HydratedChatRequest,
    isAcp: boolean,
    entries: readonly QueuedSteer[],
  ): Promise<void> {
    if (
      this.conversationRuns.getSnapshot(request.conversationId)?.status ===
      'running'
    ) {
      // Another turn started first: it takes the messages instead.
      for (const { text, browserContext } of entries) {
        this.conversationRuns.enqueueSteer(
          request.conversationId,
          text,
          undefined,
          browserContext,
        )
      }
      return
    }
    // The undelivered instruction becomes the next turn's user message, so the
    // agent continues from what the user actually asked, not from the prompt
    // that started the previous turn.
    const told = this.takeSendingTabs(request, entries)
    const next = followUpRequest(
      request,
      entries.map(({ text }) => text).join('\n\n'),
      await this.followUpContext(request),
    )
    next.messageId = entries[0]?.id
    this.toldMessages.set(next, told.join('\n\n'))
    this.followUps.add(next)
    this.goOnFromLastTurn(next, isAcp)
    await this.startRun(next)
  }

  /**
   * Ends what was recorded for the request in progress. Its steps are kept
   * only when `finished`; a turn that left the task open says so itself.
   */
  private finishRecording(conversationId: string, finished: boolean): void {
    const recording = actionCacheRecorder.current(conversationId)
    if (!recording) return
    void actionCacheRecorder
      .finish(recording, finished && !recording.unfinished)
      .catch((error) =>
        logger.warn('Recorded steps could not be saved', {
          conversationId,
          error: error instanceof Error ? error.message : String(error),
        }),
      )
  }

  /**
   * Records queued instructions that a stopped or failed run never handed to
   * the agent. They join the history as user messages marked undelivered, so
   * the panel can show them as such and the agent is told it never saw them.
   */
  private keepUndeliveredSteers(
    request: HydratedChatRequest,
    isAcp: boolean,
    entries: readonly { id: string; text: string }[],
    publish: ((messages: UIMessage[]) => boolean) | undefined,
    reason: UndeliveredReason,
  ): void {
    const conversationId = request.conversationId
    const notes = entries.map((entry) =>
      undeliveredSteerMessage(entry.id, entry.text, reason),
    )
    this.addUndelivered(conversationId, notes)

    const isKept = this.amendHistory(request, isAcp, publish, (messages) =>
      mergeUndeliveredSteers(messages, notes),
    )
    // The agent was still starting. The next turn adds them to its history.
    if (!isKept) void this.saveWithoutAgent(request, isAcp, notes, publish)
  }

  /** The conversation's messages in memory, and how they are saved. */
  private historyOf(
    request: HydratedChatRequest,
    isAcp: boolean,
  ):
    | {
        messages: UIMessage[]
        replace(messages: UIMessage[]): UIMessage[]
        saveAs: Omit<SaveConversationInput, 'messages'>
      }
    | undefined {
    const id = request.conversationId
    if (isAcp) {
      const { target, origin } = request as AcpChatRequest
      const history = this.acpMessages.get(`${target.agentId}:${id}`)
      if (!history) return undefined
      return {
        messages: history,
        // In place: a late onFinish of the stopped turn holds this array.
        replace: (messages) => {
          history.splice(0, history.length, ...messages)
          return history
        },
        saveAs: {
          id,
          targetType: target.type,
          origin,
          agentId: target.agentId,
        },
      }
    }
    const session = this.deps.sessionStore.get(id)
    if (!session) return undefined
    return {
      messages: session.agent.messages,
      replace: (messages) => {
        session.agent.messages = messages
        return messages
      },
      saveAs: { id, targetType: 'browseros', origin: request.origin },
    }
  }

  /**
   * Changes a finished run's history: in memory, in the panel, and saved.
   * False when its agent has none here.
   */
  private amendHistory(
    request: HydratedChatRequest,
    isAcp: boolean,
    publish: ((messages: UIMessage[]) => boolean) | undefined,
    change: (messages: UIMessage[]) => UIMessage[],
  ): boolean {
    const history = this.historyOf(request, isAcp)
    if (!history) return false
    const messages = history.replace(change([...history.messages]))
    publish?.(messages)
    if (shouldPersist(request)) {
      void this.persistConversation({
        ...history.saveAs,
        messages: [...messages],
      })
    }
    return true
  }

  /** Whether the user wrote the request's message, not the server. */
  private isTyped(request: HydratedChatRequest): boolean {
    return !this.internalNotes.has(request) && !this.goalTurns.has(request)
  }

  /** The request's message as the chat shows it, with its files. */
  private async sentMessage(request: HydratedChatRequest): Promise<UIMessage> {
    const attachments = request.attachments ?? []
    const imagesSupported = request.supportsImages !== false
    const { images } = await prepareAttachments(
      imagesSupported ? attachments.filter(isVisionImage) : [],
      { imagesSupported },
    )
    const files = [
      ...images.map((image) => ({
        type: 'file' as const,
        mediaType: image.mediaType,
        url: image.dataUrl,
        filename: image.name,
      })),
      ...documentFileParts(attachments, {
        includeVisionImages: !imagesSupported,
      }),
    ]
    return {
      id: request.messageId ?? crypto.randomUUID(),
      role: 'user',
      ...this.messageMetadata(request),
      parts: [
        ...(request.message
          ? [{ type: 'text' as const, text: request.message }]
          : []),
        ...files,
      ],
    }
  }

  /**
   * Saves a message as soon as it is accepted. The agent may take long to
   * start, or never do, and what the user wrote must not depend on that. The
   * turn saves it again the way the agent got it.
   */
  private async saveSentMessage(
    request: HydratedChatRequest,
    isAcp: boolean,
    updateMessages: UpdateMessages,
  ): Promise<void> {
    if (!this.isTyped(request)) return
    const own = await insist(() => this.ownHistory(request, isAcp)).catch(
      () => undefined,
    )
    if (!own) return
    const isKnown = this.fullTranscript(request.conversationId, own).some(
      ({ id }) => id === request.messageId,
    )
    if (isKnown) {
      updateMessages(own)
      return
    }
    this.newRequests.add(request)
    await this.saveWithoutAgent(
      request,
      isAcp,
      [await this.sentMessage(request)],
      updateMessages,
    )
  }

  /** Saves the message of a turn that begins, before the agent gets it. */
  private async saveTurnStart(
    request: HydratedChatRequest,
    savedAs: Omit<SaveConversationInput, 'messages'>,
    history: readonly UIMessage[],
  ): Promise<void> {
    if (!shouldPersist(request)) return
    // A message with only a document has nothing the chat can show.
    const last = history.at(-1)
    if (!last || filterValidMessages([last]).length === 0) return
    await this.persistConversation({ ...savedAs, messages: [...history] })
  }

  /**
   * Takes the server's own note for a turn that could not begin out of the
   * saved chat again: a later turn must not go by it.
   */
  private async removeNote(
    request: HydratedChatRequest,
    savedAs: Omit<SaveConversationInput, 'messages'>,
    history: readonly UIMessage[],
    noteId: string,
  ): Promise<void> {
    if (!shouldPersist(request)) return
    await this.persistConversation({
      ...savedAs,
      messages: [...history],
      removes: [noteId],
    })
  }

  /** Adds messages to a chat whose agent is not there to take them. */
  private async saveWithoutAgent(
    request: HydratedChatRequest,
    isAcp: boolean,
    added: readonly UIMessage[],
    publish: ((messages: UIMessage[]) => boolean) | undefined,
  ): Promise<void> {
    const own = await insist(() => this.ownHistory(request, isAcp)).catch(
      () => undefined,
    )
    // Saving without knowing what is there could erase it.
    if (!own) return
    // A message with only a document has nothing the chat can show.
    const visible = filterValidMessages([...added])
    const ids = new Set(visible.map((message) => message.id))
    const messages = mergeUndeliveredSteers(
      mergeUndeliveredSteers(own, visible),
      // Stopped while the chat was read: it is marked by now.
      (this.undeliveredSteers.get(request.conversationId) ?? []).filter(
        (message) => ids.has(message.id),
      ),
    )
    publish?.(messages)
    if (!shouldPersist(request) || visible.length === 0) return
    const { conversationId: id, origin, target } = request
    await this.persistConversation({
      id,
      messages: [...messages],
      targetType: target.type,
      origin,
      ...(target.type === 'browseros'
        ? {
            providerId: (request as HydratedRooChatRequest).providerId,
            modelId: (request as HydratedRooChatRequest).model,
          }
        : {
            agentId: target.agentId,
            modelId: (request as AcpChatRequest).modelId,
          }),
    })
  }

  /**
   * Keeps a message in the chat that left the queue for a turn that could not
   * start, for example because the CLI is still winding down the last one.
   * Try again then sends it, and not what it replaced. It is marked: the agent
   * must not act later by itself on one that the user stopped, and has to hear
   * about one that it refused.
   */
  private async keepUnstartedMessage(
    request: HydratedChatRequest,
    isAcp: boolean,
    updateMessages: UpdateMessages,
    isStopped: boolean,
  ): Promise<void> {
    const { conversationId } = request
    const sent = await this.sentMessage(request)
    // A model provider is sent the whole chat every time, this one included.
    const reason = isStopped
      ? 'stoppedBeforeStart'
      : isAcp
        ? 'refusedBeforeStart'
        : undefined
    const message = reason
      ? asUnanswered(sent, reason, fileNames(request))
      : sent
    const history = this.liveHistory(request, isAcp)
    if (!history) {
      // No agent holds the chat now; the next turn adds it.
      this.addUndelivered(conversationId, [message])
      if (reason) {
        await this.saveWithoutAgent(request, isAcp, [message], updateMessages)
      }
      return
    }
    // A stopped turn may still write its history once more.
    if (isStopped) this.keepMarks(conversationId, [message])
    // In place: a stopped turn may still hold this array.
    const kept = mergeUndeliveredSteers(history, [message])
    history.splice(0, history.length, ...kept)
    updateMessages(history, true)
    const saved = this.savedAs.get(conversationId)
    if (saved && shouldPersist(request)) {
      await this.persistConversation({ ...saved, messages: [...history] })
    }
  }

  /**
   * Marks what its agent had been given in a run, and what the user stopped
   * before the first word of a reply: the last message, and those before it
   * that "steer now" cut off or that an earlier turn refused.
   */
  private async markStoppedBeforeAnswer(
    request: HydratedChatRequest,
    isAcp: boolean,
    begunBy: string,
    publish: ((messages: UIMessage[]) => boolean) | undefined,
  ): Promise<void> {
    const { conversationId } = request
    const history = this.liveHistory(request, isAcp)
    const first = history?.findIndex((message) => message.id === begunBy) ?? -1
    if (!history || first < 0) return
    const start = Math.max(first, history.findLastIndex(isAnswer) + 1)
    const passedOn = history
      .slice(0, start)
      .findLastIndex(
        (message) => unansweredReason(message) !== 'refusedBeforeStart',
      )
    const stopped = history
      .slice(passedOn + 1)
      .filter(
        (message) =>
          message.role === 'user' &&
          !isServerNote(message) &&
          !isUndeliveredSteer(message) &&
          !unansweredReason(message)?.startsWith('stopped'),
      )
      .map((message) =>
        asUnanswered(
          message,
          'stoppedBeforeAnswer',
          message.id === request.messageId
            ? fileNames(request)
            : (message.metadata as UnansweredMetadata | undefined)?.files,
        ),
      )
    if (stopped.length === 0) return
    this.keepMarks(conversationId, stopped)
    const marked = mergeUndeliveredSteers(history, stopped)
    // In place, like all that a stopped turn may still hold.
    history.splice(0, history.length, ...marked)
    publish?.(history)
    const saved = this.savedAs.get(conversationId)
    if (saved && shouldPersist(request)) {
      await this.persistConversation({ ...saved, messages: [...history] })
    }
  }

  /** Has marked messages stay so when their turn writes its history late. */
  private keepMarks(
    conversationId: string,
    messages: readonly UIMessage[],
  ): void {
    this.stoppedMessages.set(conversationId, [
      ...(this.stoppedMessages.get(conversationId) ?? []),
      ...messages,
    ])
  }

  /** Adds messages for the next turn to put in the chat, each once. */
  private addUndelivered(
    conversationId: string,
    messages: readonly UIMessage[],
  ): void {
    const added = new Set(messages.map((message) => message.id))
    const pending = this.undeliveredSteers.get(conversationId) ?? []
    this.undeliveredSteers.set(conversationId, [
      ...pending.filter((message) => !added.has(message.id)),
      ...messages,
    ])
  }

  /** Hands pending undelivered notes to the turn that is starting. */
  private takeUndeliveredSteers(
    request: HydratedChatRequest,
    own: UIMessage[],
  ): UIMessage[] {
    const { conversationId } = request
    const pending = this.undeliveredSteers.get(conversationId) ?? []
    this.undeliveredSteers.delete(conversationId)
    if (!request.retry) return pending
    const known = new Set([...own, ...pending].map((message) => message.id))
    return [
      ...this.refusedByOthers(conversationId, own).filter(
        (message) => !known.has(message.id),
      ),
      ...pending,
    ]
  }

  /**
   * Messages at the end of a chat that another agent refused. Nobody was given
   * them, so the agent that Try again goes to gets them all, not only the last.
   */
  private refusedByOthers(
    conversationId: string,
    own: UIMessage[],
  ): UIMessage[] {
    const all = this.fullTranscript(conversationId, own)
    return all
      .slice(all.findLastIndex(isAnswer) + 1)
      .filter(isRefused)
      .map(withoutSavedBy)
  }

  /**
   * An agent's history without the messages it refused that another agent took
   * over and answered since, or it would do them a second time.
   */
  private withoutPassedOn(
    conversationId: string,
    owner: string,
    own: UIMessage[],
  ): UIMessage[] {
    const all = this.fullTranscript(conversationId, own)
    const answered = new Set(
      all.slice(0, all.findLastIndex(isAnswer) + 1).map(({ id }) => id),
    )
    // Another agent may as well have answered something else.
    const passedOn = new Set(
      (this.sharedHistory.get(conversationId) ?? [])
        .filter(({ id }) => answered.has(id))
        .filter((message) => savedBy(message) !== owner)
        .map(({ id }) => id),
    )
    const lastAnswer = own.findLastIndex(isAnswer)
    return own.filter(
      (message, index) =>
        index < lastAnswer || !isRefused(message) || !passedOn.has(message.id),
    )
  }

  /**
   * A run: the user's turn, then as many further turns as it needs.
   *
   * After each turn the run decides whether to continue. Messages queued
   * while the turn was busy go first; an active goal (checked now, not when
   * the run began, so a goal set mid-run takes effect) adds a continuation.
   * Only `goal_complete` and `goal_blocked` end a goal. A stop, a failed turn,
   * or an empty goal turn (which would otherwise spin forever at zero cost)
   * pauses it.
   * In Manual mode the run ends with each turn, so the user can answer; the
   * goal stays active and their next message goes on with it.
   *
   * Each turn runs under its own abort controller combined with the run's
   * signal. "Steer now" aborts that turn controller only: for a native turn
   * that cancels the model step or tool call in flight, and for an ACP turn
   * it cancels the prompt (ACP session/cancel) while the agent process and
   * its context stay up. The run signal is untouched, so the run keeps its
   * id, tabs and run record, and the chain below starts the next turn with
   * the queued instruction as its message.
   */
  private async createTurnStream(
    request: HydratedChatRequest,
    isAcp: boolean,
    abortSignal: AbortSignal,
    updateMessages: UpdateMessages,
    steer?: SteerChannel,
  ): Promise<ReadableStream<UIMessageChunk>> {
    // The turn that is streaming now, interruptible; unset while a turn is
    // being prepared and between turns. An interrupt that finds none leaves
    // the message queued: a native turn drains it at its first step, and an
    // ACP turn takes it at its end, the same as an ordinary steer. Aborting a
    // turn still being prepared could cancel an ACP prompt that carries an
    // earlier instruction before the CLI ever saw it.
    let liveTurn: AbortController | undefined
    let interrupted = false
    // Set when the interrupt is an access mode change, not a new instruction.
    let accessModeChanged = false
    let boundary = new StepBoundary(isAcp)
    const interrupt = (reason: string): boolean => {
      const turn = liveTurn
      if (!turn || abortSignal.aborted) return false
      liveTurn = undefined
      interrupted = true
      turn.abort(new DOMException(reason, 'AbortError'))
      return true
    }
    const applyAccessMode = () =>
      boundary.whenReached(() => {
        // No live turn: the next one starts in the new mode anyway.
        if (interrupt('Access mode changed')) accessModeChanged = true
      })
    this.accessModeChanges.set(request.conversationId, applyAccessMode)
    this.outages.delete(request.conversationId)
    const startTurn = async (
      turnRequest: HydratedChatRequest,
    ): Promise<ReadableStream<UIMessageChunk>> => {
      const turn = new AbortController()
      boundary = new StepBoundary(isAcp)
      this.answering.delete(request.conversationId)
      const mode = this.accessModes.get(request.conversationId)
      // In place, because internal notes are found by the request object.
      if (mode) turnRequest.accessMode = mode
      const stream = await this.runTurn(
        turnRequest,
        isAcp,
        AbortSignal.any([abortSignal, turn.signal]),
        updateMessages,
      )
      liveTurn = turn
      this.unfinishedTurns.add(request.conversationId)
      // Changed while this turn was being prepared in the old mode.
      if (this.accessModes.get(request.conversationId) !== mode) {
        applyAccessMode()
      }
      return stream
    }
    steer?.onInterrupt(() => interrupt('Interrupted by a new instruction'))

    // The first turn is prepared before the stream is returned, so setup
    // errors (unknown agent, busy session) still answer the HTTP request.
    const first = await startTurn(request)
    let iterations = 0
    // The request of the turn now streaming, for the retries below.
    let current = request
    // A reply that broke off and went on by itself is not empty.
    let hasBegun = false
    let stepFailed = false
    let unfinishedReplies = 0
    // Set while the chat is being shortened because the model refused it.
    let shortening: Shortening | undefined
    const tryAgain = async (outcome: TurnOutcome, resumeMessage: string) => {
      const retry = await this.retryTurn(
        current,
        isAcp,
        outcome,
        startTurn,
        resumeMessage,
      )
      current = retry.request
      return retry.stream
    }
    // After an error held back: the turn that goes on, or none if it ends here.
    const goOnAfterError = async (outcome: TurnOutcome) => {
      const overflow =
        outcome.heldError?.type === 'error' &&
        contextOverflow(outcome.heldError.errorText)
      if (overflow) {
        if (abortSignal.aborted) return undefined
        // Got further since: this is a new cut, not the last one failing.
        if (outcome.produced) shortening = undefined
        shortening ??= {
          times: 0,
          before: this.contextWindows.get(request.conversationId),
        }
        if (this.shortenChat(current, overflow, shortening)) {
          return tryAgain(outcome, RESUME_AFTER_SHORTENING_MESSAGE)
        }
        outcome.heldError = { type: 'error', errorText: stillTooLong(overflow) }
        return undefined
      }
      shortening = undefined
      const failure =
        outcome.heldError?.type === 'error' &&
        (isAcp ? passingAgentFailure : passingFailure)(
          outcome.heldError.errorText,
        )
      if (!failure) return undefined
      const goesOn = await this.waitForProvider(
        current,
        'baseUrl' in current ? current.baseUrl : undefined,
        // One that broke off in its reply is there.
        outcome.produced ? { ...failure, isUnreachable: false } : failure,
        abortSignal,
      )
      if (!goesOn) return undefined
      hasBegun ||= outcome.produced
      logger.warn('Retrying a turn after a transient provider error', {
        conversationId: request.conversationId,
        produced: outcome.produced,
      })
      return tryAgain(outcome, RESUME_AFTER_ERROR_MESSAGE)
    }
    // The turn that goes on after a reply that was cut off or empty, if any.
    const goOnUnfinished = (outcome: TurnOutcome) => {
      const { unfinished } = outcome
      if (!unfinished || !this.mayGoOnUnfinished(current, isAcp, outcome)) {
        unfinishedReplies = 0
        return undefined
      }
      if (unfinishedReplies >= UNFINISHED_REPLY_RETRIES) {
        // The others are told with the notice about such a reply.
        if (
          unfinished === 'silent-after-steps' ||
          (unfinished === 'empty' && hasBegun)
        ) {
          this.conversationRuns
            .activeRun(request.conversationId)
            ?.tellUser(SILENT_AFTER_STEPS_NOTICE)
        }
        return undefined
      }
      unfinishedReplies += 1
      hasBegun ||= unfinished !== 'empty'
      logger.warn('Going on after an unfinished reply', {
        conversationId: request.conversationId,
        unfinished,
        attempt: unfinishedReplies,
      })
      return tryAgain(
        // A coding agent keeps the message in its own session.
        isAcp ? { ...outcome, produced: true } : outcome,
        resumeUnfinishedMessage(unfinished),
      )
    }
    let goalBefore = getGoal(request.conversationId)
    return chainTurnStreams(
      first,
      (ended) => {
        liveTurn = undefined
        // An interrupted turn is neither a failure nor worth retrying: any
        // error it held back belongs to the turn the user replaced.
        const outcome: TurnOutcome = interrupted
          ? { produced: ended.produced, errored: false, openEnded: true }
          : ended
        if (!interrupted && !ended.errored && !abortSignal.aborted) {
          this.unfinishedTurns.delete(request.conversationId)
        }
        interrupted = false
        const changedMode = accessModeChanged
          ? this.accessModes.get(request.conversationId)
          : undefined
        accessModeChanged = false
        if (outcome.heldError) return goOnAfterError(ended)
        shortening = undefined
        this.outages.get(request.conversationId)?.over()
        if (!abortSignal.aborted && !changedMode) {
          const goingOn = goOnUnfinished(outcome)
          if (goingOn) return goingOn
        }
        iterations += 1
        if (hasBegun && outcome.notice === EMPTY_REPLY_NOTICE) {
          outcome.notice = undefined
        }
        hasBegun = false
        const following = this.nextTurnMessage(
          request,
          isAcp,
          abortSignal,
          outcome,
          iterations,
          changedMode,
        )
        const recording = actionCacheRecorder.current(request.conversationId)
        const goal = getGoal(request.conversationId)
        if (recording) {
          recording.unfinished =
            outcome.openEnded === true ||
            goal?.status === 'active' ||
            ((goal?.status === 'blocked' || goal?.status === 'paused') &&
              goal !== goalBefore)
        }
        if (!following) return undefined
        if (following.fromUser) {
          // The user's next request: not part of the task before it.
          this.finishRecording(request.conversationId, true)
          actionCacheRecorder.start(request.conversationId)
          goalBefore = goal
        }
        // A Stop must not wait for the agent to be ready: by then the chat may
        // have gone on, and the message would land behind newer ones.
        let kept: Promise<void> | undefined
        const keep = () => {
          const { messageId } = following
          if (!following.fromUser || kept) return
          let unstarted = current
          if (unstarted.messageId !== messageId) {
            // Stopped before the turn had a request of its own.
            unstarted = {
              ...followUpRequest(request, following.message, undefined),
              messageId,
            } as HydratedChatRequest
            this.goOnFromLastTurn(unstarted, isAcp)
          }
          kept = this.keepUnstartedMessage(
            unstarted,
            isAcp,
            updateMessages,
            abortSignal.aborted,
          )
        }
        abortSignal.addEventListener('abort', keep, { once: true })
        return this.startNextTurn(
          request,
          following.message,
          isAcp,
          startTurn,
          (next) => {
            current = next
            next.messageId = following.messageId
            if (following.told) this.toldMessages.set(next, following.told)
            if (following.goalContinue) this.goalContinuations.add(next)
            if (!following.fromUser) this.goalTurns.add(next)
            if (following.metadata) {
              this.internalNotes.set(next, {
                metadata: following.metadata,
                userText: this.userTextOf(request),
              })
            } else if (isAcp && changedMode) {
              // The user's queued message goes first; the CLI still has to hear
              // about the new rules, outside the message shown in the chat.
              next.userSystemPrompt = [
                next.userSystemPrompt,
                accessModeChangedMessage(changedMode),
              ]
                .filter(Boolean)
                .join('\n\n')
            }
          },
        )
          .catch(async (error) => {
            keep()
            await kept
            throw error
          })
          .finally(() => abortSignal.removeEventListener('abort', keep))
      },
      (error) => (error instanceof Error ? error.message : String(error)),
      {
        // An ACP CLI retries its provider calls and shortens its history by
        // itself. What it reports here is that its own retries are used up.
        holdError: isAcp
          ? (errorText) => passingAgentFailure(errorText) !== undefined
          : (errorText) =>
              passingFailure(errorText) !== undefined ||
              contextOverflow(errorText) !== undefined,
        // A Stop aborts the run too; that ending is forwarded as before.
        interrupted: () => interrupted && !abortSignal.aborted,
        onChunk: (chunk) => {
          boundary.observe(chunk)
          if (chunk.type === 'error') stepFailed = true
          else if (chunk.type === 'start-step') stepFailed = false
          else if (chunk.type === 'finish-step' && !stepFailed) {
            this.outages.get(request.conversationId)?.over()
          }
          if (isAnswerChunk(chunk)) this.answering.add(request.conversationId)
        },
      },
    )
  }

  /** Whether nothing else decides how a run goes on after such a reply. */
  private mayGoOnUnfinished(
    request: HydratedChatRequest,
    isAcp: boolean,
    outcome: TurnOutcome,
  ): boolean {
    const { conversationId } = request
    // It waits for the user, or the user has already typed what comes next.
    if (outcome.waitingForUser) return false
    if (this.conversationRuns.listSteers(conversationId).length > 0) {
      return false
    }
    // A coding agent's own command, such as /compact, may end without a word.
    if (isAcp && request.message.trimStart().startsWith('/')) return false
    // The goal loop goes on by itself, unless the turn did nothing.
    const mode = this.accessModes.get(conversationId) ?? request.accessMode
    return !outcome.produced || mode === 'manual' || !activeGoal(conversationId)
  }

  /**
   * Gives the chat a smaller window after the model refused it as too long.
   * False when it is as short as it can get. Then only this message is too
   * long, so the next one gets the window from before.
   */
  private shortenChat(
    request: HydratedChatRequest,
    refusal: ChatError,
    shortening: Shortening,
  ): boolean {
    const { conversationId } = request
    const window =
      this.contextWindowOf(request) ?? AGENT_LIMITS.DEFAULT_CONTEXT_WINDOW
    const sentTokens =
      this.deps.sessionStore.get(conversationId)?.agent.sentTokens
    const tokens = shorterWindow(refusal, window, sentTokens, shortening.times)
    logger.warn('The model refused the chat as too long', {
      conversationId,
      window,
      sentTokens,
      shortenedTo: tokens,
    })
    shortening.times += 1
    const next =
      tokens === undefined
        ? shortening.before
        : { model: modelOf(request), tokens }
    if (next) this.contextWindows.set(conversationId, next)
    else this.contextWindows.delete(conversationId)
    return tokens !== undefined
  }

  /** The window a chat is shortened to: the set one, or what the model took. */
  private contextWindowOf(request: HydratedChatRequest): number | undefined {
    const configured =
      'contextWindowSize' in request ? request.contextWindowSize : undefined
    const learned = this.contextWindows.get(request.conversationId)
    if (learned?.model !== modelOf(request)) return configured
    return Math.min(learned.tokens, configured ?? learned.tokens)
  }

  /** Waits out a busy provider; see provider-outage.ts. False to give up. */
  private waitForProvider(
    run: { conversationId: string; isScheduledTask?: boolean },
    baseUrl: string | undefined,
    failure: PassingFailure,
    signal: AbortSignal,
  ): Promise<boolean> {
    const { conversationId, isScheduledTask } = run
    let outage = this.outages.get(conversationId)
    if (!outage) {
      // The result of a scheduled run is all the text it streams.
      const openLine = (text: string) =>
        isScheduledTask
          ? undefined
          : this.conversationRuns
              .activeRun(conversationId)
              ?.openStatusLine(text)
      outage = new ProviderOutage(openLine, this.deps.outageClock)
      this.outages.set(conversationId, outage)
    }
    return outage.wait(failure, isOnThisComputer(baseUrl), signal)
  }

  /**
   * Re-runs a turn that failed on a transient provider error. Partial output is never sent twice: a turn that failed before
   * producing anything is run again as-is (its unanswered user message is
   * taken off the history first, since the turn appends it again), and a turn
   * cut off mid-reply keeps what it produced and continues from there.
   */
  private async retryTurn(
    failed: HydratedChatRequest,
    isAcp: boolean,
    outcome: TurnOutcome,
    startTurn: (
      request: HydratedChatRequest,
    ) => Promise<ReadableStream<UIMessageChunk>>,
    resumeMessage: string,
  ): Promise<{
    request: HydratedChatRequest
    stream: ReadableStream<UIMessageChunk>
  }> {
    // Re-running the same request object keeps its internal-note metadata
    // (the first turn of a resumed run stays marked as the resume note).
    let request = failed
    if (outcome.produced || !this.dropUnansweredUserMessage(failed, isAcp)) {
      request = followUpRequest(
        failed,
        resumeMessage,
        await this.followUpContext(failed),
      )
      if (this.goalContinuations.has(failed)) {
        this.goalContinuations.add(request)
      }
      this.internalNotes.set(request, {
        metadata: TURN_CONTINUED_METADATA,
        userText: this.userTextOf(failed),
      })
      this.goOnFromLastTurn(request, isAcp)
    }
    const stream = await startTurn(request)
    return { request, stream }
  }

  /**
   * Takes the user message a failed, output-free turn left at the end of the
   * agent's history, so re-running that turn does not add it twice.
   * Thoughts the turn had before it failed go too: they are no answer yet.
   * What Roo itself said meanwhile is kept for the reply of the next attempt.
   * False when the history does not end on exactly that message.
   */
  private dropUnansweredUserMessage(
    request: HydratedChatRequest,
    isAcp: boolean,
  ): boolean {
    const messages = this.liveHistory(request, isAcp)
    if (!messages) return false
    const index = messages.findLastIndex(
      (message) => message.role !== 'assistant' || isAnswer(message),
    )
    const last = messages[index]
    if (last?.role !== 'user') return false
    if (typedText(last) !== request.message) return false
    this.conversationRuns.keepNotices(
      request.conversationId,
      messages.slice(index + 1).flatMap(noticesIn),
    )
    // The next attempt has a note of its own. What the user typed is only
    // replaced by a save that holds it again.
    if (isServerNote(last)) this.nameRemoved(request.conversationId, [last.id])
    const session = this.deps.sessionStore.get(request.conversationId)
    // The turns of an ACP agent hold its array.
    if (isAcp) messages.splice(index)
    else if (session) session.agent.messages = messages.slice(0, index)
    return true
  }

  /**
   * Decides what Try again means, from what the conversation holds, and turns
   * the request into that. The client cannot know: its copy may be older.
   *
   * Returns what the user asked, which a restart has to find again. That is
   * not the message when the agent is told to go on with a broken reply.
   */
  private async resolveRetry(
    request: HydratedChatRequest,
    isAcp: boolean,
  ): Promise<{ id: string; text: string }> {
    const own = request.retry ? await this.ownHistory(request, isAcp) : []
    const all = this.fullTranscript(request.conversationId, own)
    const plan = request.retry
      ? planRetry(all, request)
      : ({ kind: 'new' } as const)
    // Without an id, the same words may be a new message that got lost.
    const byText = request.messageId === undefined
    request.messageId ??= crypto.randomUUID()
    const typed = { id: request.messageId, text: request.message }
    if (plan.kind === 'new' || (plan.kind === 'answered' && byText)) {
      return typed
    }
    const asked = requestIn(plan.request)
    const isSame = byText || holdsRequest(plan.request, request.messageId)
    // In place, because internal notes are found by the request object.
    if (!isSame) {
      request.selectedText = undefined
      request.selectedTextTruncated = undefined
      request.selectedTextTotalLength = undefined
      request.selectedTextSource = undefined
      request.attachments = attachmentsOf(plan.request)
    }
    if (plan.kind === 'again') {
      const { takesOver } = (plan.request.metadata ?? {}) as TakesOverMetadata
      if (takesOver !== undefined) this.takesOver.set(request, takesOver)
      // What cannot be read any more goes by what the client sent.
      const readable = asked.text || partsOf(plan.request).length > 0
      request.message = readable ? asked.text : request.message
      request.messageId = asked.id
      return asked
    }
    this.takesOver.set(request, asked.id)
    const noteToAgent: InternalNote = {
      metadata: { ...TURN_CONTINUED_METADATA, triedAgain: true },
      userText: asked.text,
    }
    this.internalNotes.set(request, noteToAgent)
    // A note that got no answer is replaced, like a message would be.
    const note = plan.kind === 'answered' ? undefined : plan.note
    request.messageId = note?.id ?? crypto.randomUUID()
    request.retry = note !== undefined || undefined
    const others = workOfOthers(
      all,
      plan,
      own.filter((message) => message.id !== note?.id),
    )
    const { knows, work, later } = others
    if (!knows || work.length > 0 || later.length > 0) {
      // Another agent worked on it, whose part this one is never sent. It
      // needs the pictures and documents too.
      request.message = handOverMessage(all, plan, others)
      noteToAgent.metadata.tells = toldInHandOver(all, plan, others)
      this.handOvers.set(request, request.message)
      return asked
    }
    request.message = continueMessage(plan)
    // The history holds the pictures, and the documents if the turn began.
    request.attachments =
      isSame && !attachedDocumentsOf(plan.request)
        ? request.attachments?.filter(
            (file) => !file.mediaType.startsWith('image/'),
          )
        : undefined
    return asked
  }

  /**
   * The messages the request's agent has, or will load for its next turn.
   * Throws when they cannot be read: taken for an empty chat, Try again would
   * send the message twice and have its work done again.
   */
  private async ownHistory(
    request: HydratedChatRequest,
    isAcp: boolean,
  ): Promise<UIMessage[]> {
    const { conversationId, target } = request
    const agentId = target.type === 'browseros' ? undefined : target.agentId
    const owner = historyOwner(target.type, agentId)
    if (
      shouldPersist(request) &&
      !(await this.readSharedHistory(conversationId, owner))
    ) {
      throw unreadableChatError()
    }
    const live = this.liveHistory(request, isAcp)
    if (live) return live
    if (!shouldPersist(request)) return this.clientHistory(request)
    const saved = await this.storedMessagesOf(conversationId, owner)
    // The row is gone (for example deleted in another view): what the client
    // still shows is the chat's history.
    return saved ?? this.clientHistory(request)
  }

  /**
   * What an agent saved in a chat, or null when the row does not exist.
   * Throws when it cannot be read.
   */
  private async storedMessagesOf(
    conversationId: string,
    owner: string,
  ): Promise<UIMessage[] | null> {
    try {
      const stored = await this.getConversationStore().get(conversationId)
      return stored ? ownMessages(stored, owner) : null
    } catch (error) {
      logger.warn('Failed to read the saved conversation', {
        conversationId,
        error: error instanceof Error ? error.message : String(error),
      })
      throw unreadableChatError()
    }
  }

  /** What an agent saved in a chat. Throws when that cannot be read. */
  private async savedMessagesOf(
    conversationId: string,
    owner: string,
  ): Promise<UIMessage[]> {
    return (await this.storedMessagesOf(conversationId, owner)) ?? []
  }

  /**
   * The chat as the client sent it along, without the message it sends now.
   * Read once, because Try again then changes the request.
   */
  private clientHistory(request: HydratedChatRequest): UIMessage[] {
    const known = this.clientHistories.get(request)
    if (known) return known
    const { messageId, message, retry, previousConversation = [] } = request
    const last = previousConversation.length - 1
    // An older client sends no ids, and this message as the last one.
    const sent = previousConversation.some(({ id }) => id !== undefined)
      ? previousConversation.findIndex(({ id }) => id === messageId)
      : previousConversation.findLastIndex(
          ({ role, content }, index) =>
            role === 'user' && content === message && (retry || index === last),
        )
    const history = previousConversation
      .map(
        ({ role, content, id }, index): UIMessage => ({
          id: (index === sent ? messageId : id) ?? crypto.randomUUID(),
          role,
          parts: [{ type: 'text', text: content }],
        }),
      )
      // Try again looks for the message in here.
      .filter(
        (each, index) => typedText(each).trim() && (retry || index !== sent),
      )
    this.clientHistories.set(request, history)
    return history
  }

  private liveHistory(
    request: HydratedChatRequest,
    isAcp: boolean,
  ): UIMessage[] | undefined {
    const { conversationId } = request
    return isAcp
      ? this.acpMessages.get(
          `${(request as AcpChatRequest).target.agentId}:${conversationId}`,
        )
      : this.deps.sessionStore.get(conversationId)?.agent.messages
  }

  /** Marks the last reply of a run that ended before that reply did. */
  private settleReply(
    request: HydratedChatRequest,
    isAcp: boolean,
    status: string,
    openedBy: string | undefined,
    publish: ((messages: UIMessage[]) => boolean) | undefined,
  ): void {
    const { conversationId } = request
    // Stopped after the last word of a reply, that reply is complete.
    const isStopped =
      status === 'aborted' && this.unfinishedTurns.has(conversationId)
    this.unfinishedTurns.delete(conversationId)
    if (!openedBy || (status !== 'failed' && !isStopped)) return
    const isMarked = this.markReplyCutOff(request, isAcp, openedBy, publish)
    if (!isMarked && isStopped) this.cutOffTurns.set(conversationId, openedBy)
  }

  /**
   * Marks the reply of a turn that failed or was stopped, so that Try again
   * goes on from it, also after a restart, instead of taking it for a finished
   * one.
   */
  private markReplyCutOff(
    request: HydratedChatRequest,
    isAcp: boolean,
    openedBy: string,
    publish: ((messages: UIMessage[]) => boolean) | undefined,
  ): boolean {
    const history = this.liveHistory(request, isAcp)
    if (!history || !markCutOff(history, openedBy)) return false
    publish?.(history)
    const saved = this.savedAs.get(request.conversationId)
    if (saved && shouldPersist(request)) {
      void this.persistConversation({ ...saved, messages: [...history] })
    }
    return true
  }

  /** The same for a reply that its turn writes only after it was stopped. */
  private markLateReply(
    conversationId: string,
    openedBy: string,
    history: UIMessage[],
  ): void {
    if (this.cutOffTurns.get(conversationId) !== openedBy) return
    this.cutOffTurns.delete(conversationId)
    markCutOff(history, openedBy)
  }

  /**
   * Leaves the note of an abandoned run when a resumed one failed before any
   * reply. Its error went only to the panels that were open, if any.
   */
  private noteFailedResume(
    request: HydratedChatRequest,
    isAcp: boolean,
    publish: ((messages: UIMessage[]) => boolean) | undefined,
  ): void {
    const history = this.liveHistory(request, isAcp)
    if (!history) return
    const resumed = history.findLastIndex(
      (message) =>
        (message.metadata as Partial<RunResumedMetadata> | undefined)
          ?.runResumed === true,
    )
    if (resumed < 0 || history.slice(resumed).some(isReply)) return
    history.push(runAbandonedMessage('resume_failed', this.userTextOf(request)))
    publish?.(history)
    const saved = this.savedAs.get(request.conversationId)
    if (saved && shouldPersist(request)) {
      void this.persistConversation({ ...saved, messages: [...history] })
    }
  }

  /** The id for this turn's message: the client's, unless it is taken. */
  private newMessageId(
    request: HydratedChatRequest,
    history: UIMessage[],
  ): string {
    const id = request.messageId
    const taken = this.fullTranscript(request.conversationId, history).some(
      (message) => message.id === id,
    )
    return id && !taken ? id : crypto.randomUUID()
  }

  /**
   * What the agent's history is without the message Try again sends anew,
   * which is still unanswered. Notes that the failed run never delivered stay.
   * `undo` is for a turn that cannot start after all, which must leave the
   * message where it was.
   */
  private withoutRetriedMessage(
    request: HydratedChatRequest,
    history: UIMessage[],
  ): { history: UIMessage[]; undo: () => void } {
    // It was saved, or kept after a Stop, while its agent was starting.
    const unchanged = {
      history: this.newRequests.has(request)
        ? history.filter((message) => message.id !== request.messageId)
        : history,
      undo: () => {},
    }
    if (!request.retry) return unchanged
    // Once only: a transient error runs this same request again by itself.
    request.retry = undefined
    const { conversationId } = request
    const all = this.fullTranscript(conversationId, history)
    const { messageId } = request
    const index =
      messageId === undefined
        ? -1
        : all.findLastIndex((message) => holdsRequest(message, messageId))
    const after = restOfTurn(all, index)
    if (index < 0 || after.some(isReply)) return unchanged
    const dropped = new Set(
      [all[index], ...after.filter(isBlankReply)]
        .filter((message) => message !== undefined)
        .map((message) => message.id),
    )
    const others = (messages: UIMessage[]) =>
      messages.filter((message) => !dropped.has(message.id))
    const shared = this.sharedHistory.get(conversationId)
    if (shared) this.sharedHistory.set(conversationId, others(shared))
    this.removedMessages.set(conversationId, dropped)
    return {
      history: others(history),
      undo: () => {
        this.removedMessages.delete(conversationId)
        if (shared) this.sharedHistory.set(conversationId, shared)
      },
    }
  }

  private async startNextTurn(
    request: HydratedChatRequest,
    message: string,
    isAcp: boolean,
    startTurn: (
      request: HydratedChatRequest,
    ) => Promise<ReadableStream<UIMessageChunk>>,
    onRequest?: (request: HydratedChatRequest) => void,
  ): Promise<ReadableStream<UIMessageChunk>> {
    const next = followUpRequest(
      request,
      message,
      await this.followUpContext(request),
    )
    this.followUps.add(next)
    this.goOnFromLastTurn(next, isAcp)
    onRequest?.(next)
    return await startTurn(next)
  }

  /** Records that a request goes on from the turn that just ended. */
  private goOnFromLastTurn(request: HydratedChatRequest, isAcp: boolean): void {
    const opener = lastTurnOpener(this.liveHistory(request, isAcp) ?? [])
    if (opener) this.takesOver.set(request, requestIn(opener).id)
  }

  /** Metadata for the message a request adds to the history, if it has any. */
  private messageMetadata(request: HydratedChatRequest):
    | {
        metadata: Partial<InternalNoteMetadata> &
          TakesOverMetadata &
          TellsMetadata
      }
    | undefined {
    const note = this.internalNotes.get(request)
    const takesOver = this.takesOver.get(request)
    if (!note && takesOver === undefined) return undefined
    return {
      metadata: {
        ...note?.metadata,
        ...(takesOver !== undefined && { takesOver }),
      },
    }
  }

  /**
   * The next turn's message, or undefined when the run is done.
   * `changedMode` is set when the turn was ended to change the access mode.
   */
  private nextTurnMessage(
    request: HydratedChatRequest,
    isAcp: boolean,
    abortSignal: AbortSignal,
    outcome: TurnOutcome,
    iterations: number,
    changedMode?: ChatAccessMode,
  ):
    | {
        message: string
        /** The same as the agent reads it, when that says more. */
        told?: string
        fromUser: boolean
        messageId?: string
        metadata?: InternalNoteMetadata
        goalContinue?: true
      }
    | undefined {
    if (abortSignal.aborted) return undefined
    if (isAcp) this.settleAcpGoalFromText(request)
    // A failed turn is not retried on its own. Anything still queued stays on
    // the run and is kept as undelivered when the run settles as failed.
    if (outcome.errored) return undefined
    // At a turn boundary; this also completes a pending "steer now".
    const queued = this.conversationRuns.queuedSteers(request.conversationId)
    const [first] = queued
    const steers = this.conversationRuns.takeTurnSteers(request.conversationId)
    const told = this.takeSendingTabs(request, queued)
    if (first && steers.length > 0) {
      // They become one message, which keeps the id of the first.
      this.recordDelivered(request.conversationId, [
        {
          id: first.id,
          text: steers.join('\n\n'),
          ...(outcome.produced &&
            !outcome.openEnded &&
            !changedMode && { isNext: true }),
        },
      ])
    }
    // Manual mode waits for the user's go-ahead, so nothing is sent for them.
    const mode =
      this.accessModes.get(request.conversationId) ?? request.accessMode
    const goal =
      mode === 'manual' ? undefined : activeGoal(request.conversationId)
    if (steers.length === 0 && changedMode) {
      return {
        message: [
          accessModeChangedMessage(changedMode),
          ...(goal && !outcome.waitingForUser ? [GOAL_CONTINUE_MESSAGE] : []),
        ].join('\n\n'),
        // Still the same task.
        fromUser: false,
        metadata: ACCESS_MODE_CHANGED_METADATA,
      }
    }
    if (steers.length === 0) {
      if (!goal) {
        if (outcome.notice) {
          this.conversationRuns
            .activeRun(request.conversationId)
            ?.tellUser(outcome.notice, { atEnd: true })
        }
        return undefined
      }
      // The agent presented a card and must wait for the user's answer.
      if (outcome.waitingForUser) return undefined
      // Nothing was produced and no tools ran: re-entering would repeat an
      // empty message forever. Stop and say so rather than spin.
      if (!outcome.produced) {
        logger.warn('Goal loop stopped after an empty turn', {
          conversationId: request.conversationId,
          iterations,
        })
        this.pauseFailedGoal(request.conversationId)
        this.conversationRuns
          .activeRun(request.conversationId)
          ?.tellUser(EMPTY_GOAL_REPLY_NOTICE)
        return undefined
      }
    }
    const hasSteers = steers.length > 0
    return {
      message: hasSteers
        ? steers.join('\n\n')
        : [...steers, ...(goal ? [GOAL_CONTINUE_MESSAGE] : [])].join('\n\n'),
      ...(hasSteers && { told: told.join('\n\n') }),
      fromUser: hasSteers,
      messageId: hasSteers ? first?.id : undefined,
      ...(hasSteers && goal && { goalContinue: true as const }),
      ...(!hasSteers && goal && { metadata: GOAL_CONTINUED_METADATA }),
    }
  }

  /**
   * Pauses the goal of a run that ended without finishing it: like after a
   * Stop, the next, possibly unrelated, message must not go on with it.
   */
  private pauseFailedGoal(conversationId: string): void {
    const paused = pauseGoal(conversationId)
    if (paused) this.failedGoals.add(paused)
  }

  /**
   * Try again of the run that failed goes on with its goal. Any other message
   * leaves the goal paused, also for a later Try again.
   */
  private settleFailedGoal(request: HydratedChatRequest): void {
    const goal = getGoal(request.conversationId)
    if (goal && this.failedGoals.delete(goal) && request.retry) {
      resumeGoal(request.conversationId)
    }
  }

  /**
   * ACP agents have no goal tools, so they report the terminal state in their
   * final message instead. It counts only for the goal the turn was given: the
   * user may have set a new one while the agent was finishing the old.
   */
  private settleAcpGoalFromText(request: HydratedChatRequest): void {
    const goal = activeGoal(request.conversationId)
    if (!goal || goal !== this.acpTurnGoals.get(request.conversationId)) return
    const lastText = this.lastAcpAssistantText(request as AcpChatRequest)
    const outcome = lastText ? goalOutcomeFromText(lastText) : undefined
    if (outcome) {
      finishGoal(request.conversationId, outcome.status, outcome.message)
    }
  }

  /**
   * The latest assistant text of the turn that just ended. Only messages after
   * that turn's own user message count: an older reply's marker must not end
   * (or block) a goal that is still being worked on.
   */
  private lastAcpAssistantText(request: AcpChatRequest): string | undefined {
    const history = this.acpMessages.get(
      `${request.target.agentId}:${request.conversationId}`,
    )
    const turnStart = this.acpTurnStarts.get(request.conversationId)
    if (!history || !turnStart) return undefined
    const start = history.findIndex((message) => message.id === turnStart)
    if (start < 0) return undefined
    for (let index = history.length - 1; index > start; index--) {
      const message = history[index]
      if (message?.role !== 'assistant') continue
      const text = partsOf(message)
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
    updateMessages: UpdateMessages,
  ): Promise<ReadableStream<UIMessageChunk>> {
    if (request.accessMode) {
      this.conversationRuns.setAccessMode(
        request.conversationId,
        request.accessMode,
      )
    }
    if (shouldPersist(request)) {
      await this.readSharedHistory(
        request.conversationId,
        historyOwner(
          request.target.type,
          request.target.type === 'browseros'
            ? undefined
            : request.target.agentId,
        ),
      )
    }
    if (isAcp) {
      return await this.processAcpMessage(
        request as AcpChatRequest,
        abortSignal,
        updateMessages,
      )
    }
    return await this.processRooMessage(
      request as HydratedRooChatRequest,
      abortSignal,
      updateMessages,
    )
  }

  /**
   * Before an agent other than the last one works in a conversation, reads what
   * is saved in it, so saving this agent's messages does not erase the rest.
   * False when that could not be read: it is tried again before the next save.
   */
  private async readSharedHistory(
    conversationId: string,
    owner: string,
  ): Promise<boolean> {
    if (this.historyOwners.get(conversationId) === owner) return true
    let saved: UIMessage[]
    try {
      const stored = await this.getConversationStore().get(conversationId)
      saved = withUnsaved(
        stored ? withSavedBy(stored) : [],
        this.unsaved.get(conversationId)?.messages ?? [],
      )
    } catch (error) {
      logger.warn('Failed to read the saved conversation', {
        conversationId,
        error: error instanceof Error ? error.message : String(error),
      })
      return false
    }
    this.historyOwners.set(conversationId, owner)
    // Only its own messages: the agent loads them as its history when it
    // starts here, unless it already has a history that was built without them.
    const alreadyStarted =
      this.acpMessages.has(`${owner}:${conversationId}`) ||
      this.deps.sessionStore.get(conversationId) !== undefined
    if (
      saved.length > 0 &&
      (alreadyStarted || saved.some((message) => savedBy(message) !== owner))
    ) {
      this.sharedHistory.set(conversationId, closeUnfinishedToolParts(saved))
    } else {
      this.sharedHistory.delete(conversationId)
    }
    return true
  }

  /**
   * The messages for an agent, with what was said by the ones before it that
   * are gone. `history` is what the agent has itself.
   */
  private promptWithEarlierChat(
    conversationId: string,
    goneOwners: ReadonlySet<string>,
    history: UIMessage[],
    messages: UIMessage[],
  ): UIMessage[] {
    const transcript = this.fullTranscript(conversationId, history)
    const isKnown = new Set(history.flatMap(toldInNote))
    const earlier = transcript.filter(
      (message) =>
        goneOwners.has(savedBy(message) ?? '') && !isKnown.has(message.id),
    )
    return withEarlierChat(messages, transcript, new Set(earlier))
  }

  /** Those that answered in a conversation before this agent and are gone. */
  private async goneOwners(
    conversationId: string,
    owner: string,
  ): Promise<ReadonlySet<string>> {
    const gone = new Set<string>()
    const shared = this.sharedHistory.get(conversationId) ?? []
    for (const other of new Set(shared.map(savedBy))) {
      if (other && other !== owner && (await this.isAgentGone(other))) {
        gone.add(other)
      }
    }
    return gone
  }

  /**
   * Whether the one that answered was deleted. All model providers save as one
   * owner, so for them it is not known, and what they said is passed on.
   */
  private async isAgentGone(owner: string): Promise<boolean> {
    if (owner === historyOwner('browseros')) return true
    try {
      return (await this.getAcpAgentStore().get(owner)) === null
    } catch {
      return false
    }
  }

  /** An agent's messages in their place among what other agents saved. */
  private fullTranscript(
    conversationId: string,
    messages: UIMessage[],
  ): UIMessage[] {
    const shared = this.sharedHistory.get(conversationId)
    if (!shared) return messages
    const own = new Map(messages.map((message) => [message.id, message]))
    const sharedIds = new Set(shared.map((message) => message.id))
    return [
      ...shared.map((message) => own.get(message.id) ?? message),
      ...messages.filter((message) => !sharedIds.has(message.id)),
    ]
  }

  async getRunSnapshot(conversationId: string): Promise<
    | (ConversationRunSnapshot & {
        target?: ChatRequest['target']
        incognito?: boolean
      })
    | undefined
  > {
    const snapshot =
      await this.conversationRuns.getPreparedSnapshot(conversationId)
    return (
      snapshot && {
        ...snapshot,
        target: this.runTargets.get(conversationId),
        ...(this.incognitoConversations.has(conversationId) && {
          incognito: true,
        }),
      }
    )
  }

  runningConversationIds(): string[] {
    return this.conversationRuns.runningConversationIds()
  }

  /** The coding agents with a turn in flight. */
  runningAgentIds(): string[] {
    return [
      ...new Set(
        this.runningConversationIds().flatMap((id) => {
          const agentId = this.runningAgentOf(id)
          return agentId ? [agentId] : []
        }),
      ),
    ]
  }

  /**
   * Ends every run of an agent that was deleted, the way the user's Stop does:
   * what it said so far is kept and nothing follows it.
   */
  async stopAgentRuns(agentId: string): Promise<void> {
    await Promise.all(
      this.runningConversationIds()
        .filter((id) => this.runningAgentOf(id) === agentId)
        .map((id) => this.stop(id)),
    )
  }

  private runningAgentOf(conversationId: string): string | undefined {
    const target = this.runTargets.get(conversationId)
    return target && 'agentId' in target ? target.agentId : undefined
  }

  subscribe(
    conversationId: string,
    runId?: string,
    from?: number,
  ): ReadableStream<UIMessageChunk> | undefined {
    if (!this.conversationRuns.getSnapshot(conversationId)) return undefined
    return this.conversationRuns.subscribe(conversationId, runId, from)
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
    const { conversationId } = request
    const { agentId, type } = request.target
    // Before any wait: a delete meanwhile has to find and drop it.
    const used = this.acpConversationAgents.get(conversationId)?.has(agentId)
    const agentIds = this.addAcpConversationAgent(conversationId, agentId)
    let agent: AcpAgentDefinition | null | undefined
    try {
      agent = await this.getAcpAgentStore().get(agentId)
    } finally {
      if (agent?.type !== type && !used) {
        agentIds.delete(agentId)
        if (
          agentIds.size === 0 &&
          this.acpConversationAgents.get(conversationId) === agentIds
        ) {
          this.acpConversationAgents.delete(conversationId)
        }
      }
    }
    if (!agent || agent.type !== type) return
    noteLegacyChatMode(request, 'warm')

    const browserContext = await resolveBrowserContextPageIds(
      this.deps.browser,
      request.browserContext,
    )
    // Deleted meanwhile: nothing would end an agent started now.
    if (this.acpConversationAgents.get(conversationId) !== agentIds) return
    const acpToolLease = this.getOrCreateAcpToolLease(
      request,
      browserContext,
      request.userWorkingDir ?? agent.workingDirectory,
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
      // One mode: chat turns always get the full tool catalogue.
      readOnly: false,
      accessMode: request.accessMode,
      persist: shouldPersist(request),
      browserContext,
    })
  }

  /**
   * The tab closed. `chats` is what its browser window knows: the chats that
   * the tab showed, and those that another open tab shows. The panel of a
   * closed tab moves to the next one without a message to the server.
   */
  async removePanelTab(
    tabId: number,
    chats: { closed?: string[]; shown?: string[] } = {},
  ): Promise<void> {
    this.conversationRuns.removePanelTab(tabId)
    const over: string[] = []
    for (const [conversationId, tabIds] of this.incognitoTabs) {
      const wasThere = tabIds.delete(tabId)
      if (!wasThere && !chats.closed?.includes(conversationId)) continue
      if (
        tabIds.size === 0 &&
        !chats.shown?.includes(conversationId) &&
        !this.conversationRuns.hasTabs(conversationId)
      )
        over.push(conversationId)
    }
    // Nobody can come back to it: it is in no tab and not in the history.
    await Promise.all(
      over.map((conversationId) =>
        this.deleteSession(conversationId).catch((error) =>
          logger.warn('Failed to end an incognito chat', {
            conversationId,
            ...agentErrorLog(error),
          }),
        ),
      ),
    )
  }

  releasePanelTab(tabId: number): void {
    this.conversationRuns.releasePanelTab(tabId)
  }

  replacePanelTab(fromTabId: number, toTabId: number): void {
    this.conversationRuns.replacePanelTab(fromTabId, toTabId)
    this.browserSession()?.pages?.replaceTab?.(fromTabId, toTabId)
    this.tabOwnership()?.replaceTab(fromTabId, toTabId)
    for (const tabIds of this.incognitoTabs.values()) {
      if (tabIds.delete(fromTabId)) tabIds.add(toTabId)
    }
  }

  async stop(conversationId: string, error?: string): Promise<boolean> {
    const stopped = await this.conversationRuns.stop(conversationId, error)
    // Stop is an explicit "not now": a goal must not silently resume on the
    // next, possibly unrelated, message. It waits to be resumed.
    if (stopped) pauseStoppedGoal(conversationId)
    return stopped
  }

  /**
   * Stops a run nobody will continue, such as a scheduled one, and closes the
   * page it worked on. False when nothing was running. `error` is what it ends
   * with when it was not the user who stopped it.
   */
  async endRun(conversationId: string, error?: string): Promise<boolean> {
    const agentIds = [...(this.acpConversationAgents.get(conversationId) ?? [])]
    const stopped = await this.stop(conversationId, error)
    // Ending the run began this already; wait until the agent is gone.
    await Promise.all(
      agentIds.map((id) => this.getAcpRuntime().discard(id, conversationId)),
    )
    const session = this.deps.sessionStore.get(conversationId)
    if (stopped && session?.scheduledPageId !== undefined) {
      const pageId = session.scheduledPageId
      session.scheduledPageId = undefined
      this.closeScheduledPage(pageId, conversationId)
    }
    return stopped
  }

  subscribePanelAssignments() {
    return this.conversationRuns.subscribePanelAssignments()
  }

  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: session changes and message persistence must share one ordered transaction
  private async processRooMessage(
    request: HydratedRooChatRequest,
    abortSignal: AbortSignal,
    updateMessages: UpdateMessages,
  ): Promise<ReadableStream<UIMessageChunk>> {
    const { sessionStore } = this.deps
    noteLegacyChatMode(request, 'browseros')

    const llmConfig = await resolveLLMConfig(request, this.deps.rooId)

    let session = sessionStore.get(request.conversationId)

    const agentConfig: ResolvedAgentConfig = {
      conversationId: request.conversationId,
      provider: llmConfig.provider,
      providerId: llmConfig.providerId,
      model: llmConfig.model,
      apiKey: llmConfig.apiKey,
      baseUrl: llmConfig.baseUrl,
      temperature: llmConfig.temperature,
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
      contextWindowSize: this.contextWindowOf(request),
      userSystemPrompt: request.userSystemPrompt,
      workingDir: request.userWorkingDir,
      supportsImages: request.supportsImages,
      supportsReasoning: request.supportsReasoning,
      accessMode: request.accessMode,
      isScheduledTask: request.isScheduledTask,
      origin: request.origin,
      declinedApps: request.declinedApps,
      rooId: this.deps.rooId,
    }

    const contextChanges: string[] = []

    const mcpServerKey = this.buildMcpServerKey(request.browserContext)

    // Snapshot the inputs the cached session was built with, before any
    // rebuild. rebuildSession restamps these, so both change detection and the
    // notices below must read from this snapshot, not from the (possibly
    // rebuilt) session.
    const requestAccessMode = agentConfig.accessMode ?? 'full'
    const promptConfig = sessionPromptConfig(agentConfig)
    const prior = session && {
      mcpServerKey: session.mcpServerKey,
      workingDir: session.workingDir,
      accessMode: session.accessMode,
      modelConfig: session.modelConfig,
      promptConfig: session.promptConfig,
    }

    const mcpChanged = !!prior && prior.mcpServerKey !== mcpServerKey
    const workspaceChanged =
      !!prior && prior.workingDir !== request.userWorkingDir
    const accessModeChanged = !!prior && prior.accessMode !== requestAccessMode
    const modelConfigChanged =
      !!prior &&
      !isDeepStrictEqual(prior.modelConfig, sessionModelConfig(agentConfig))
    const promptConfigChanged =
      !!prior &&
      (prior.promptConfig === undefined ||
        !isDeepStrictEqual(prior.promptConfig, promptConfig))

    // An agent reads the tools of a custom MCP server once, when it is built,
    // so one that did not connect then is looked for again on each message.
    const customMcpUrls = new Set(
      request.browserContext?.customMcpServers?.map((server) => server.url),
    )
    const missingMcpServers =
      session?.agent.missingMcpServers?.filter((url) =>
        customMcpUrls.has(url),
      ) ?? []
    let connectableMcpServers: string[] = []
    if (session && missingMcpServers.length > 0) {
      session.mcpServerRetry ??= new McpServerRetry()
      connectableMcpServers =
        await session.mcpServerRetry.findConnectable(missingMcpServers)
      abortSignal.throwIfAborted()
    }
    const customMcpToolsChanged =
      !!session &&
      !mcpChanged &&
      connectableMcpServers.length === 0 &&
      (await session.agent.customMcpToolsChanged(abortSignal))
    abortSignal.throwIfAborted()

    // One rebuild reflects every change, because rebuildSession reads the
    // current agentConfig, mcpServerKey, and request.
    if (
      session &&
      (mcpChanged ||
        customMcpToolsChanged ||
        workspaceChanged ||
        accessModeChanged ||
        modelConfigChanged ||
        promptConfigChanged ||
        connectableMcpServers.length > 0)
    ) {
      logger.info('Rebuilding session for mid-conversation input changes', {
        conversationId: request.conversationId,
        mcpChanged,
        customMcpToolsChanged,
        workspaceChanged,
        accessModeChanged,
        modelConfigChanged,
        promptConfigChanged,
        connectableMcpServerCount: connectableMcpServers.length,
      })
      session = await this.rebuildSession(
        session,
        request,
        agentConfig,
        mcpServerKey,
        missingMcpServers.filter((url) => !connectableMcpServers.includes(url)),
        abortSignal,
      )
    }

    // Emit one notice per change, reading pre-rebuild values from `prior`.
    // Independent of how many rebuilds ran (at most one), so a turn that
    // changes several inputs still tells the model about each of them.
    if (mcpChanged && prior) {
      contextChanges.push(describeMcpChange(prior.mcpServerKey, mcpServerKey))
    }
    const connectedMcpServers = connectableMcpServers.filter(
      (url) => !session?.agent.missingMcpServers.includes(url),
    )
    if (connectedMcpServers.length > 0) {
      contextChanges.push(describeMcpChange('', connectedMcpServers.join(',')))
    }
    if (workspaceChanged && prior) {
      contextChanges.push(
        describeWorkspaceChange(prior.workingDir, request.userWorkingDir),
      )
    }

    if (!session) {
      // Read before anything is built. A session that is kept without its saved
      // history would count as an empty chat, and be saved as one.
      const savedHistory = await this.savedOwnHistory(request)
      const { pageId: scheduledPageId, browserContext } =
        await this.initialBrowserContext(request)

      const outputFileAccess = this.newOutputFileAccess(request.conversationId)
      const { agent, browserToolLease } = await this.createRooAgent(
        agentConfig,
        browserContext,
        outputFileAccess,
      )
      if (abortSignal.aborted) {
        // Stopped meanwhile: the chat may already have gone on without it.
        browserToolLease.revoke()
        await agent.dispose()
        if (scheduledPageId !== undefined) {
          this.closeScheduledPage(scheduledPageId, request.conversationId)
        }
        abortSignal.throwIfAborted()
      }
      session = {
        agent,
        browserToolLease,
        scheduledPageId,
        browserContext,
        mcpServerKey,
        workingDir: request.userWorkingDir,
        accessMode: requestAccessMode,
        modelConfig: sessionModelConfig(agentConfig),
        promptConfig,
        outputFileAccess,
      }
      if (savedHistory.length > 0) {
        session.agent.messages = savedHistory
        logger.info('Hydrated conversation history from database', {
          conversationId: request.conversationId,
          messageCount: savedHistory.length,
        })
      } else if (
        !shouldPersist(request) &&
        request.previousConversation?.length
      ) {
        session.agent.messages.push(...this.clientHistory(request))
        logger.info('Injected previous conversation history', {
          conversationId: request.conversationId,
          messageCount: request.previousConversation.length,
        })
      }
      // A stopped run may have rebuilt its session meanwhile.
      const late = sessionStore.get(request.conversationId)
      sessionStore.set(request.conversationId, session)
      late?.browserToolLease.revoke()
      await late?.agent.dispose()
    }

    this.noteMissingCustomApps(request, session)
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
    // Site rules read through tools follow the same switch as the prompt.
    session.browserToolLease.updateTurn?.({
      memoryAllowed: this.shouldUseMemory(request),
    })
    // Memory is read before the message is wrapped, so the prompt carries it
    // alongside the page. A disabled toggle or an incognito turn skips the
    // read entirely rather than leaving the block empty.
    // The active tab's URL selects site rules and site playbooks too.
    const memory = this.shouldUseMemory(request)
      ? await this.getMemory().retrieve(
          this.userTextOf(request),
          request.conversationId,
          { url: resolvedMessageContext?.activeTab?.url },
        )
      : undefined
    // Attachments are read into the prompt: images stay images for a vision
    // model, documents become text. A file the model cannot read is reported
    // in the prompt instead of silently disappearing.
    const preparedAttachments = await prepareAttachments(
      request.attachments ?? [],
      {
        imagesSupported: request.supportsImages !== false,
        signal: abortSignal,
        outputFileAccess: session.outputFileAccess,
      },
    )
    // document_read / document_parse_invoice follow filesystem_read's rules;
    // they learn this session's workspace here. Chat turns are never read-only.
    scopeDocumentReads(session.outputFileAccess, {
      readOnly: false,
      workspaceDir: session.workingDir,
    })
    // Try again may come from a panel that no longer has the files.
    const attachedDocuments =
      formatAttachmentsForPrompt(preparedAttachments) ||
      attachedDocumentsOf(
        session.agent.messages.find(({ id }) => id === request.messageId),
      )
    const userContent =
      formatUserMessage(
        this.toldMessages.get(request) ?? request.message,
        resolvedMessageContext,
        request.selectedText,
        request.selectedTextSource,
        memory,
        request.selectedTextTruncated,
        request.selectedTextTotalLength,
      ) + attachedDocuments

    // A scheduled run records its browser actions into the action cache, or
    // is told to replay the ones an earlier run recorded (lib/action-cache).
    if (
      request.isScheduledTask &&
      !abortSignal.aborted &&
      !this.followUps.has(request) &&
      !this.internalNotes.has(request)
    ) {
      const replayHint = await beginScheduledActionCache(
        request.conversationId,
        request.message,
      ).catch(() => undefined)
      if (replayHint) contextChanges.push(replayHint)
    }

    const takeoverNote = heldTakeoverNote(askUserBroker, request.conversationId)
    if (takeoverNote) contextChanges.push(takeoverNote)

    const contextPrefix =
      contextChanges.length > 0
        ? `${contextChanges.map((c) => `[Context: ${c}]`).join('\n')}\n\n`
        : ''

    const goneOwners = await this.goneOwners(
      request.conversationId,
      historyOwner('browseros'),
    )
    // Stopped while it was prepared: the chat may already hold later messages.
    abortSignal.throwIfAborted()

    // Persist the *raw* user text in session.agent.messages so it
    // round-trips clean to the client's useChat state and to any
    // future history reload. The wrapped form (browser context +
    // <selected_text> + <USER_QUERY>) is built as a transient prompt
    // copy below — the LLM sees it, the user-visible state never
    // does.
    // Instructions an earlier stopped run never delivered join the history
    // before this turn's message, in the order they were typed.
    // Whatever produced this history (a reload from SQLite, a rebuilt session,
    // a fork or edit-and-resend branch, client-supplied history), a tool call
    // left without a result would make the provider reject the whole prompt,
    // so one is closed here before the turn starts.
    session.agent.messages = closeUnfinishedToolParts(
      mergeUndeliveredSteers(
        this.withoutPassedOn(
          request.conversationId,
          historyOwner('browseros'),
          session.agent.messages,
        ),
        this.takeUndeliveredSteers(request, session.agent.messages),
      ),
    )
    const historyBeforeTurn = session.agent.messages
    const retried = this.withoutRetriedMessage(request, historyBeforeTurn)
    const messagesBeforeTurn = retried.history
    session.agent.messages = [...messagesBeforeTurn]
    // A turn owns its steers. Clearing here means a steer delivered in an
    // earlier turn is never replayed into this one on a reused session.
    session.steered = []
    const imageFiles = preparedAttachments.images.map((image) => ({
      type: 'file' as const,
      mediaType: image.mediaType,
      url: image.dataUrl,
      filename: image.name,
    }))
    const documentFiles = preparedAttachments.documents.map(documentFilePart)
    session.agent.appendUserMessage(request.message, [
      ...imageFiles,
      ...documentFiles,
    ])
    const promptUserText =
      contextPrefix +
      userContent +
      (this.goalContinuations.has(request)
        ? `\n\n${GOAL_CONTINUE_MESSAGE}`
        : '')
    const wrappedUserMessageId = this.newMessageId(request, messagesBeforeTurn)
    // A note the server wrote is marked, so it is shown as a notice, kept
    // out of the conversation preview, and never taken for the user's words.
    const noted = this.messageMetadata(request)
    session.agent.messages = session.agent.messages.map(
      (message, index, all) =>
        index === all.length - 1
          ? withAttachedDocumentsMetadata(
              { ...message, id: wrappedUserMessageId, ...noted },
              attachedDocuments,
            )
          : message,
    )

    // Only the request copy is changed. session.agent.messages keeps everything
    // so it still persists to SQLite and renders in the client history; the
    // model must not see replayed reasoning (see stripReasoningParts), calls of
    // tools it does not have, or another connection's ids and screenshots.
    const { ownReplies } = session
    const { toolNames } = session.agent
    const replayable = dropEmptyTextParts(
      sanitizeMessagesForToolset(
        plainEarlierReplies(
          filterValidMessages(withReadableParts(session.agent.messages)),
          {
            isOwnReply: (message) => ownReplies?.has(message) === true,
            nativeComputer:
              toolNames.has('computer') &&
              computerUseFlavor(agentConfig.provider, agentConfig.model) !==
                undefined,
            plainToolCallIds: needsPlainToolCallIds(
              agentConfig.provider,
              agentConfig.model,
            ),
            toolNames,
          },
        ),
        toolNames,
      ),
    )
    const promptUiMessages = this.promptWithEarlierChat(
      request.conversationId,
      goneOwners,
      session.agent.messages,
      withUndeliveredPromptText(
        withoutDocumentFileParts(
          withAttachedDocuments(stripReasoningParts(replayable)),
        ),
      ).map((message) =>
        message.id === wrappedUserMessageId && message.role === 'user'
          ? {
              ...message,
              parts: [
                { type: 'text' as const, text: promptUserText },
                ...imageFiles,
              ],
            }
          : message,
      ),
    )

    // What the turn works on must outlive compaction, also when it only goes on.
    session.agent.turnMessages = countTurnMessages(promptUiMessages)
    session.agent.rooNotes = new Set(
      promptUiMessages
        .filter(isServerNote)
        .map((message) => typedText(message).trim()),
    )

    // Publish canonical display history before model work can call loopback MCP
    // or a second panel hydrates this server-owned run.
    updateMessages(session.agent.messages, true)
    const savedAs = {
      id: request.conversationId,
      targetType: 'browseros' as const,
      origin: request.origin,
      providerId: agentConfig.providerId,
      modelId: agentConfig.model,
    }
    await this.saveTurnStart(request, savedAs, session.agent.messages)
    abortSignal.throwIfAborted()
    // What a mid-turn checkpoint saves before the reply built so far.
    const checkpointBase = [...session.agent.messages]
    let turnSettled = false

    try {
      const stream = await createAgentUIStream({
        agent: session.agent.toolLoopAgent,
        uiMessages: promptUiMessages,
        abortSignal,
        // Without this the reply is saved with an empty id, and the panel
        // cannot branch from it, find it or tell it from other replies.
        generateMessageId: () => crypto.randomUUID(),
        // Without this the SDK substitutes its masking default, which discards
        // the status code, provider code, and message of every mid-stream
        // failure - including every rate limit and credit exhaustion.
        onError: (error: unknown) => {
          const log = {
            conversationId: request.conversationId,
            provider: agentConfig.provider,
            model: agentConfig.model,
            ...streamErrorLog(error, [
              agentConfig.apiKey,
              agentConfig.secretAccessKey,
              agentConfig.sessionToken,
            ]),
          }
          if (isToolError(error)) logger.info('Agent tool failed', log)
          else logger.error('Agent stream failed', log)
          return streamErrorText(error, { provider: agentConfig.provider })
        },
        onFinish: async ({
          messages,
          isAborted,
        }: {
          messages: UIMessage[]
          isAborted: boolean
        }) => {
          // From here the turn's own save is authoritative; a checkpoint still
          // in flight must not overwrite it with a partial reply.
          turnSettled = true
          // `messages` starts with the request copy, which leaves things out.
          // Only what follows this turn's own message is new.
          const turnStart = messages.findIndex(
            (message) => message.id === wrappedUserMessageId,
          )
          const turnMessages = messages.slice(turnStart)
          // A Stop, a "steer now" or a failure mid-tool leaves that tool call
          // without a result. Record one now, or the next turn's prompt is
          // rejected (MissingToolResultsError) and the panel shows it running
          // forever. A Stop cancels the stream, which the SDK does not always
          // report as isAborted, so the turn's own signal (aborted by a Stop
          // and by a "steer now") decides the wording. Partial text is kept;
          // only a text part cut off before its first delta is dropped.
          const cutOff = abortSignal.aborted || isAborted
          // First the notices: a reply that has nothing else is not blank.
          const settled = withNotices(
            closeUnfinishedToolParts(
              dropEmptyTextParts(turnMessages),
              cutOff ? STOPPED_TOOL_ERROR_TEXT : undefined,
            ),
            this.conversationRuns.takeNotices(request.conversationId),
          ).filter(
            // A turn that failed before any reply still reports one.
            (message) => message.role === 'user' || !isBlankReply(message),
          )
          // The SDK only saw the prompt copy, without the document file parts
          // or the attached-document metadata the chat keeps.
          const shownTurn = session.agent.messages.find(
            (message) => message.id === wrappedUserMessageId,
          )
          const restored = settled.map((message) =>
            message.id === wrappedUserMessageId &&
            message.role === 'user' &&
            shownTurn
              ? shownTurn
              : message,
          )
          // Mid-run instructions were folded into the model prompt, not into the
          // SDK's message list, so they are merged back here, inside the turn
          // they were typed in. Without this the next turn reloads a
          // transcript that has lost them.
          const steered = session.steered?.splice(0) ?? []
          // One reply answers them all, so each takes over the one before it.
          let earlier = wrappedUserMessageId
          const addition = ({ id, text }: RunMessage): UIMessage => {
            const takesOver = earlier
            earlier = id
            return {
              id,
              role: 'user',
              metadata: { takesOver } satisfies TakesOverMetadata,
              parts: [{ type: 'text', text }],
            }
          }
          session.agent.messages = mergeUndeliveredSteers(
            [
              ...messagesBeforeTurn,
              // Only of this turn: what was in the chat before stays there.
              ...filterValidMessages(
                insertSteerMessages(
                  restored,
                  steered,
                  addition,
                  wrappedUserMessageId,
                ),
              ),
            ],
            // A stop can settle the run before this callback lands; the
            // instructions it never delivered must survive this rewrite.
            [
              ...(this.stoppedMessages.get(request.conversationId) ?? []),
              ...(this.undeliveredSteers.get(request.conversationId) ?? []),
            ],
          )
          this.markLateReply(
            request.conversationId,
            wrappedUserMessageId,
            session.agent.messages,
          )
          session.agent.messages = this.joinHalfReply(
            request.conversationId,
            session.agent.messages,
            wrappedUserMessageId,
          )
          const known = new Set(messagesBeforeTurn)
          session.ownReplies ??= new WeakSet()
          for (const message of session.agent.messages) {
            if (!known.has(message)) session.ownReplies.add(message)
          }
          updateMessages(session.agent.messages)

          const turnCompleted = endsWithAssistantReply(session.agent.messages)

          logger.info('Agent execution complete', {
            conversationId: request.conversationId,
            totalMessages: session.agent.messages.length,
            turnCompleted,
          })

          if (shouldPersist(request)) {
            // Without a reply too: what the user wrote must not get lost.
            await this.persistConversation({
              ...savedAs,
              messages: session.agent.messages,
            })

            // Durable history now holds this turn, so it is safe to learn from
            // it. Deliberately not awaited: extraction is a model call, and the
            // user's stream is already complete.
            if (memory && turnCompleted) {
              const assistantMessage = lastAssistantText(session.agent.messages)
              if (assistantMessage) {
                void this.getMemory().learn({
                  conversationId: request.conversationId,
                  userMessage: this.userTextOf(request),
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

      return this.withStepCheckpoints(
        request,
        stream,
        checkpointBase,
        () => turnSettled || abortSignal.aborted,
        savedAs,
      )
    } catch (error) {
      // What the user wrote stays, for Try again. After a Stop the chat may
      // have gone on, so then nothing is taken back.
      if (!this.isTyped(request) && !abortSignal.aborted) {
        retried.undo()
        session.agent.messages = historyBeforeTurn
        updateMessages(historyBeforeTurn)
        await this.removeNote(
          request,
          savedAs,
          historyBeforeTurn,
          wrappedUserMessageId,
        )
      }
      throw error
    }
  }

  /** Ends all work in a chat that the user deletes, and what it saves. */
  async deleteConversation(conversationId: string): Promise<void> {
    this.deletedConversations.add(conversationId)
    await this.deleteSession(conversationId)
  }

  /**
   * Notes the tab of an incognito chat, and marks a new one on the disk. A chat
   * that was ever a normal one, or may have been, keeps its files.
   */
  private async noteIncognitoChat(request: ChatRequest): Promise<void> {
    const { conversationId } = request
    const tabIds = this.incognitoTabs.get(conversationId)
    if (!this.incognitoConversations.has(conversationId)) {
      if (!tabIds) return
      this.incognitoTabs.delete(conversationId)
      await unmarkIncognitoChat(conversationId).catch((error) =>
        logger.warn('Failed to keep the files of a chat', {
          conversationId,
          ...agentErrorLog(error),
        }),
      )
      return
    }
    const openIn = browserContextTabIds(request.browserContext)
    if (tabIds) {
      for (const tabId of openIn) tabIds.add(tabId)
      return
    }
    try {
      if (
        this.savedAs.has(conversationId) ||
        (await this.getConversationStore().get(conversationId))
      )
        return
      this.incognitoTabs.set(conversationId, new Set(openIn))
      await markIncognitoChat(conversationId)
    } catch (error) {
      logger.warn('Failed to mark the files of an incognito chat', {
        conversationId,
        ...agentErrorLog(error),
      })
    }
  }

  /** The files of an incognito chat have a folder of their own, to go with it. */
  private newOutputFileAccess(conversationId: string): BrowserOutputFileAccess {
    return createBrowserOutputFileAccess(() =>
      this.incognitoTabs.has(conversationId)
        ? incognitoOutputFolder(conversationId)
        : undefined,
    )
  }

  /** Keeps the files of a saved chat, and of one started again meanwhile. */
  private async removeIncognitoFiles(conversationId: string): Promise<void> {
    try {
      if (await this.getConversationStore().get(conversationId)) return
      if (
        this.incognitoConversations.has(conversationId) ||
        this.conversationRuns.activeRun(conversationId)
      )
        return
      await removeIncognitoChatFiles(conversationId)
    } catch (error) {
      logger.warn('Failed to remove the scratch files of an incognito chat', {
        conversationId,
        ...agentErrorLog(error),
      })
    }
  }

  async deleteSession(
    conversationId: string,
  ): Promise<{ deleted: boolean; sessionCount: number }> {
    const wasIncognito = this.incognitoTabs.has(conversationId)
    const mode = this.modeAfterRun(conversationId)
    // Before anything waits: an agent that is ending can still say something.
    for (const agentId of this.acpConversationAgents.get(conversationId) ??
      []) {
      this.lateReplies.delete(`${agentId}:${conversationId}`)
    }
    const runDeleted = await this.conversationRuns.delete(conversationId)
    // A deleted conversation's goal must not linger in memory or SQLite.
    clearGoal(conversationId)
    this.sentFrom.delete(conversationId)
    this.contextWindows.delete(conversationId)
    this.outages.delete(conversationId)
    this.undeliveredSteers.delete(conversationId)
    this.historyOwners.delete(conversationId)
    this.sharedHistory.delete(conversationId)
    this.removedMessages.delete(conversationId)
    this.runTargets.delete(conversationId)
    this.incognitoConversations.delete(conversationId)
    this.incognitoTabs.delete(conversationId)
    this.acpTurnStarts.delete(conversationId)
    this.acpTurnGoals.delete(conversationId)
    this.savedAs.delete(conversationId)
    this.latestSaves.delete(conversationId)
    this.unsaved.delete(conversationId)
    this.answering.delete(conversationId)
    this.unfinishedTurns.delete(conversationId)
    this.cutOffTurns.delete(conversationId)
    this.stoppedMessages.delete(conversationId)
    this.notedMissingCustomApps.delete(conversationId)
    this.accessModes.delete(conversationId)
    this.unreadModes.delete(conversationId)
    this.recordedRuns.delete(conversationId)
    await this.deps.browserMcp
      .forgetDownloads?.(conversationId, mode)
      .catch(() => undefined)
    // A deleted conversation must not be resumed after a restart.
    await this.getRunStates()
      .delete(conversationId)
      .catch(() => undefined)
    let acpDeleted = false
    const acpAgentIds = this.acpConversationAgents.get(conversationId)
    if (acpAgentIds) {
      this.acpConversationAgents.delete(conversationId)
      await Promise.all(
        [...acpAgentIds].map(async (agentId) => {
          await this.getAcpRuntime()
            .close(agentId, conversationId, { discardPersistentState: true })
            .catch((error) => {
              // Not every CLI supports session/close. Its process has ended all
              // the same, and what Roo holds for the conversation still has to go.
              logger.warn('Failed to discard an ACP session', {
                agentId,
                conversationId,
                ...agentErrorLog(error),
              })
            })
          this.acpMessages.delete(`${agentId}:${conversationId}`)
        }),
      )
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
    if (wasIncognito) await this.removeIncognitoFiles(conversationId)
    return {
      deleted: deleted || acpDeleted || runDeleted,
      sessionCount: this.deps.sessionStore.count(),
    }
  }

  isAcpSession(conversationId: string): boolean {
    return this.acpConversationAgents.has(conversationId)
  }

  private addAcpConversationAgent(
    conversationId: string,
    agentId: string,
  ): Set<string> {
    const agentIds =
      this.acpConversationAgents.get(conversationId) ?? new Set<string>()
    this.acpConversationAgents.set(conversationId, agentIds.add(agentId))
    return agentIds
  }

  private acpVisibleUserMessage(
    request: AcpChatRequest,
    messageId: string,
    attachedDocuments: string,
    files: UIMessage['parts'],
    documentFiles: UIMessage['parts'],
  ): UIMessage {
    return withAttachedDocumentsMetadata(
      {
        id: messageId,
        role: 'user',
        ...this.messageMetadata(request),
        parts: [
          ...(request.message
            ? [{ type: 'text' as const, text: request.message }]
            : []),
          ...files,
          ...documentFiles,
        ],
      },
      attachedDocuments,
    )
  }

  private acpPromptMessages(
    conversationId: string,
    goneOwners: ReadonlySet<string>,
    history: UIMessage[],
    messageId: string,
    promptText: string,
    files: UIMessage['parts'],
  ): UIMessage[] {
    return this.promptWithEarlierChat(
      conversationId,
      goneOwners,
      history,
      withoutDocumentFileParts(
        withUndeliveredPromptText(withAttachedDocuments(history)),
      ).map((message) =>
        message.id === messageId
          ? {
              ...message,
              parts: [{ type: 'text' as const, text: promptText }, ...files],
            }
          : message,
      ),
    )
  }

  private async processAcpMessage(
    request: AcpChatRequest,
    abortSignal: AbortSignal,
    updateMessages: UpdateMessages,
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
    noteLegacyChatMode(request, 'acp')

    const scheduledPage = request.isScheduledTask
      ? await this.scheduledAgentPage(request)
      : undefined
    const browserContext = scheduledPage
      ? scheduledPage.browserContext
      : await resolveBrowserContextPageIds(
          this.deps.browser,
          request.browserContext,
        )
    const acpToolLease = this.getOrCreateAcpToolLease(
      request,
      browserContext,
      request.userWorkingDir ?? agent.workingDirectory,
    )
    const historyKey = `${agent.id}:${request.conversationId}`
    const history: UIMessage[] =
      this.acpMessages.get(historyKey) ??
      (await this.loadAcpDisplayHistory(agent.id, request))
    const memory = this.shouldUseMemory(request)
      ? await this.getMemory().retrieve(
          this.userTextOf(request),
          request.conversationId,
          { url: browserContext?.activeTab?.url },
        )
      : undefined
    const preparedAttachments = await prepareAttachments(
      request.attachments ?? [],
      {
        imagesSupported: request.supportsImages !== false,
        signal: abortSignal,
        outputFileAccess: this.acpToolLeases.get(request.conversationId)
          ?.outputFileAccess,
      },
    )
    scopeDocumentReads(
      this.acpToolLeases.get(request.conversationId)?.outputFileAccess,
      {
        readOnly: false,
        workspaceDir: request.userWorkingDir ?? agent.workingDirectory,
      },
    )
    const attachedDocuments = formatAttachmentsForPrompt(preparedAttachments)
    const userContent =
      formatUserMessage(
        this.toldMessages.get(request) ?? request.message,
        browserContext,
        request.selectedText,
        request.selectedTextSource,
        memory,
        request.selectedTextTruncated,
        request.selectedTextTotalLength,
      ) + attachedDocuments
    const promptBase = [
      request.userSystemPrompt?.trim(),
      scheduledPage && scheduledAgentInstructions(scheduledPage.pageId),
      heldTakeoverNote(askUserBroker, request.conversationId),
      userContent,
    ]
      .filter(Boolean)
      .join('\n\n')
    // ACP agents have no goal tools, so the standing goal travels in the prompt
    // and the agent reports the terminal state in its final text.
    const goal = activeGoal(request.conversationId)
    const promptText = acpPromptWithGoal(
      promptBase,
      goal,
      request.accessMode,
      this.goalContinuations.has(request),
    )
    const goneOwners = await this.goneOwners(request.conversationId, agent.id)
    // Stopped while it was prepared: the chat may already hold later messages.
    abortSignal.throwIfAborted()
    // Instructions an earlier stopped run never delivered join the history
    // before this turn's message. In place: other closures hold this array.
    const withNotes = mergeUndeliveredSteers(
      this.withoutPassedOn(request.conversationId, agent.id, history),
      this.takeUndeliveredSteers(request, history),
    )
    history.splice(0, history.length, ...withNotes)
    const historyBeforeTurn = [...history]
    const retried = this.withoutRetriedMessage(request, historyBeforeTurn)
    history.splice(0, history.length, ...retried.history)
    const messageId = this.newMessageId(request, history)
    // Images travel as attachments; documents are folded into the prompt
    // text, so only their file parts stay on the visible message.
    const files = preparedAttachments.images.map((image) => ({
      type: 'file' as const,
      mediaType: image.mediaType,
      url: image.dataUrl,
      filename: image.name,
    }))
    const documentFiles = preparedAttachments.documents.map(documentFilePart)
    const visibleUserMessage = this.acpVisibleUserMessage(
      request,
      messageId,
      attachedDocuments,
      files,
      documentFiles,
    )
    history.push(visibleUserMessage)
    this.acpMessages.set(historyKey, history)
    this.addAcpConversationAgent(request.conversationId, agent.id)
    // The goal outcome is read only from replies after this message.
    this.acpTurnStarts.set(request.conversationId, messageId)
    if (goal) this.acpTurnGoals.set(request.conversationId, goal)
    else this.acpTurnGoals.delete(request.conversationId)
    const promptMessages = this.acpPromptMessages(
      request.conversationId,
      goneOwners,
      history,
      messageId,
      promptText,
      files,
    )
    const checkpointBase = [...history]
    let turnSettled = false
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
      readOnly: false,
      accessMode: request.accessMode,
      // The agent's session record holds the whole chat. A scheduled run is
      // never continued, so nothing needs its record later either.
      persist: shouldPersist(request),
      permissions: {
        runId:
          this.conversationRuns.getSnapshot(request.conversationId)?.runId ??
          messageId,
        accessMode: () =>
          this.accessModes.get(request.conversationId) ??
          request.accessMode ??
          'full',
        unattended: request.isScheduledTask === true,
        // Reaches the agent as the user's next message, like one typed while
        // it works.
        onNote: (note) => void this.steer(request.conversationId, note),
      },
      messages: promptMessages,
      browserContext,
      outputFileAccess: this.acpToolLeases.get(request.conversationId)
        ?.outputFileAccess,
      scheduled: request.isScheduledTask,
      abortSignal,
      onAgentReady: () => acpToolLease.beginTurn?.(abortSignal),
      onFinish: async ({ messages, isAborted }) => {
        turnSettled = true
        const existingIds = new Set(history.map((message) => message.id))
        // ACP replays history with ignoreIncompleteToolCalls, so an unfinished
        // tool call cannot break the next prompt; it is closed anyway so the
        // panel shows it stopped instead of running forever.
        const settled = withNotices(
          closeUnfinishedToolParts(
            messages,
            abortSignal.aborted || isAborted
              ? STOPPED_TOOL_ERROR_TEXT
              : undefined,
          ),
          this.conversationRuns.takeNotices(request.conversationId),
        )
        history.push(
          ...settled.filter(
            (message) => !existingIds.has(message.id) && !isBlankReply(message),
          ),
        )
        this.markLateReply(request.conversationId, messageId, history)
        const whole = this.joinHalfReply(
          request.conversationId,
          history,
          messageId,
        )
        history.splice(0, history.length, ...whole)
        // A stop can settle the run before this callback lands; keep the
        // instructions it never delivered after the partial reply.
        const pending = new Set(
          (this.undeliveredSteers.get(request.conversationId) ?? []).map(
            (message) => message.id,
          ),
        )
        if (pending.size > 0) {
          const ordered = [
            ...history.filter((message) => !pending.has(message.id)),
            ...history.filter((message) => pending.has(message.id)),
          ]
          history.splice(0, history.length, ...ordered)
        }
        updateMessages(history)

        // An incognito turn never reaches SQLite. A turn that failed before any
        // reply is saved too, so what the user typed is not lost. So is a turn
        // cut short by "steer now", before the next one ends.
        if (shouldPersist(request)) {
          await this.persistConversation({
            id: request.conversationId,
            messages: history,
            targetType: agent.type,
            origin: request.origin,
            agentId: agent.id,
            modelId: streamInput.agent.modelId,
          })

          if (memory && !isAborted && endsWithAssistantReply(history)) {
            const assistantMessage = lastAssistantText(history)
            if (assistantMessage) {
              void this.getMemory().learn({
                conversationId: request.conversationId,
                userMessage: this.userTextOf(request),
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
    updateMessages(history, true)
    const savedAs = {
      id: request.conversationId,
      targetType: agent.type,
      origin: request.origin,
      agentId: agent.id,
      modelId: streamInput.agent.modelId,
    }
    // A scheduled run is over with its last turn.
    if (!request.isScheduledTask) {
      // The last piece of an earlier late answer can still come: only what was
      // not shown of it is new.
      const earlier = this.lateReplies.get(historyKey)
      const shown = earlier?.shown ?? 0
      this.lateReplies.set(historyKey, {
        // Without what is bulky or only meant for this turn.
        request: {
          ...request,
          attachments: undefined,
          messageId: undefined,
          retry: undefined,
          goal: undefined,
        },
        savedAs,
        replyId: earlier?.replyId,
        messageId: crypto.randomUUID(),
        from: shown,
        shown,
      })
    }
    await this.saveTurnStart(request, savedAs, history)
    abortSignal.throwIfAborted()
    let stream: ReadableStream<UIMessageChunk>
    try {
      stream = this.withStepCheckpoints(
        request,
        await this.getAcpRuntime().stream(streamInput),
        checkpointBase,
        () => turnSettled || abortSignal.aborted,
        savedAs,
      )
    } catch (error) {
      // What the user wrote stays, for Try again. After a Stop the chat may
      // have gone on, so then nothing is taken back.
      if (!abortSignal.aborted) {
        if (this.isTyped(request)) {
          // The agent never got it, and hears of it with the next message.
          const at = history.findIndex((message) => message.id === messageId)
          const sent = history[at]
          if (sent) {
            const files = fileNames(request)
            history[at] = asUnanswered(sent, 'refusedBeforeStart', files)
          }
          updateMessages(history)
          await this.saveTurnStart(request, savedAs, history)
        } else {
          retried.undo()
          history.splice(0, history.length, ...historyBeforeTurn)
          updateMessages(history)
          await this.removeNote(request, savedAs, history, messageId)
        }
      }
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
    void this.noteUnreachableCustomApps(request, abortSignal).catch((error) =>
      logger.warn('Could not tell the user about a custom app', {
        conversationId: request.conversationId,
        ...anyErrorLog(error),
      }),
    )
    return stream
  }

  /** A scheduled agent run's page: opened by its first turn, then reused. */
  private async scheduledAgentPage(
    request: AcpChatRequest,
  ): Promise<{ pageId?: number; browserContext?: BrowserContext }> {
    const { conversationId } = request
    const open = this.acpScheduledPages.get(conversationId)
    if (open) {
      return {
        pageId: open.pageId,
        browserContext: await refreshBrowserContext(
          this.deps.browser,
          open.browserContext,
        ),
      }
    }
    const page = await this.initialBrowserContext(request)
    this.acpScheduledPages.set(conversationId, page)
    return page
  }

  /**
   * Saves the turn's progress after each completed step, so a restart
   * mid-turn loses at most the step in flight. Only persisted conversations
   * are saved, and never after the turn's own final save has begun.
   */
  private withStepCheckpoints(
    request: HydratedChatRequest,
    stream: ReadableStream<UIMessageChunk>,
    base: readonly UIMessage[],
    settled: () => boolean,
    persistInput: Omit<SaveConversationInput, 'messages'>,
  ): ReadableStream<UIMessageChunk> {
    if (!shouldPersist(request)) return stream
    let assistantId: string | undefined
    return checkpointSteps(stream, async (assistant) => {
      // The final save leaves it out, but would not take it back.
      if (isBlankReply(assistant)) return
      // The id stays stable across this turn's checkpoints even when the
      // stream did not name its message.
      assistantId ??= assistant.id || crypto.randomUUID()
      const messages = closeUnfinishedToolParts([
        ...base.filter((message) => message.id !== assistantId),
        { ...assistant, id: assistantId },
      ])
      // Checked right before the save is queued: the store writes in order,
      // so the turn's final save (queued after this flag is set) lands last.
      if (settled()) return
      await this.persistConversation({ ...persistInput, messages })
      await this.recordRunProgress(request.conversationId)
    })
  }

  private getRunStates(): RunStateStore {
    this.runStates ??= new DbRunStateStore()
    return this.runStates
  }

  private beginRunState(
    request: HydratedChatRequest,
    isAcp: boolean,
    runId: string,
    asked: { id: string; text: string },
    resumption: RunResumption | undefined,
  ): void {
    // A resumed run continues the saved conversation, so only persisted,
    // non-scheduled runs are recorded. Scheduled runs keep their own history.
    if (!shouldPersist(request)) return
    const progress = resumption?.progress ?? initialRunProgress(request)
    const recorded = {
      runId,
      progress,
      signIns: new Set(
        progress.tabs.filter((tab) => tab.signIn).map((tab) => tab.id),
      ),
      delivered: progress.messages ?? [],
    }
    this.recordedRuns.set(request.conversationId, recorded)
    // Something may have been queued while the run was being prepared.
    recorded.progress = this.withRunMessages(request.conversationId, {
      ...progress,
      browserId: this.browserId(),
    })
    this.stopNotingSignIns ??= askUserBroker.subscribe((open) =>
      this.noteSignIns(open),
    )
    const names = resumption?.customMcpServerNames ?? []
    const droppedAttachments = resumption?.droppedAttachments ?? []
    const hadSelectedText = resumption?.hadSelectedText === true
    const handOver = resumption?.handOver ?? this.handOvers.get(request)
    void this.getRunStates()
      .begin({
        conversationId: request.conversationId,
        runId,
        mode: isAcp ? 'acp' : 'native',
        userRequest: resumption?.userRequest ?? asked.text,
        request: {
          ...sanitizeRunRequest(request),
          // Not the stand-in, or a resume would take it for the chat's mode.
          ...(this.unreadModes.has(request.conversationId) && {
            accessMode: this.unreadModes.get(request.conversationId),
          }),
          // What a resume looks for in the saved history is the user's message.
          messageId: resumption?.requestId ?? asked.id,
          ...(names.length > 0 && { [STORED_CUSTOM_MCP_NAMES_KEY]: names }),
          ...(droppedAttachments.length > 0 && {
            [STORED_ATTACHMENT_NAMES_KEY]: droppedAttachments,
          }),
          ...(hadSelectedText && { [STORED_SELECTED_TEXT_KEY]: true }),
          ...(handOver && { [STORED_HAND_OVER_KEY]: handOver }),
        },
        progress: recorded.progress,
        resumeCount: resumption?.resumeCount ?? 0,
        startedAt: resumption?.startedAt ?? Date.now(),
      })
      .catch((error) => {
        logger.warn('Failed to record run state', {
          conversationId: request.conversationId,
          error: error instanceof Error ? error.message : String(error),
        })
      })
  }

  /**
   * A settled run's record is removed: only a run still going is kept, so the
   * request is not stored any longer than a resume needs it.
   */
  private finishRunState(conversationId: string, runId: string): void {
    if (this.recordedRuns.get(conversationId)?.runId === runId) {
      this.recordedRuns.delete(conversationId)
    }
    if (this.recordedRuns.size === 0) {
      this.stopNotingSignIns?.()
      this.stopNotingSignIns = undefined
    }
    // A record left behind would have the task done again after a restart.
    void insist(() => this.getRunStates().finish(conversationId, runId)).catch(
      (error) =>
        logger.warn('Failed to remove the record of a settled run', {
          conversationId,
          error: error instanceof Error ? error.message : String(error),
        }),
    )
  }

  /**
   * Records, after a saved step, that the conversation exists and which tabs
   * the run owns (with their URLs), so a resume can tell a deleted
   * conversation from an unsaved one and take its own tabs back. Written only
   * when it changed.
   */
  private async recordRunProgress(conversationId: string): Promise<void> {
    const recorded = this.recordedRuns.get(conversationId)
    if (!recorded) return
    const pages = await this.deps.browser.listPages().catch(() => [])
    const panelTabs = this.conversationRuns
      .panelTabsOf(conversationId)
      .flatMap((id) => {
        const url = pages.find((page) => page.tabId === id)?.url
        return url ? [{ id, url }] : []
      })
    recorded.steps = (recorded.steps ?? 0) + 1
    const progress = this.withRunMessages(conversationId, {
      saved: true,
      requestSaved: true,
      tabs: this.ownedRunTabs(conversationId, pages, recorded.signIns),
      browserId: this.browserId(),
      ...(panelTabs.length > 0 && { panelTabs }),
      stepsSinceResume: recorded.steps,
      lastStepAt: Date.now(),
    })
    // Written every step: the step count and time are what let a long task
    // survive any number of restarts (see planRunRecovery).
    recorded.progress = progress
    await this.getRunStates()
      .updateProgress(conversationId, recorded.runId, progress)
      .catch(() => undefined)
  }

  /** Progress with all that the user added to the run so far. */
  private withRunMessages(
    conversationId: string,
    progress: RunProgress,
  ): RunProgress {
    const { messages: _earlier, sentFrom: _from, ...rest } = progress
    const queued = this.conversationRuns.queuedSteers(conversationId)
    const sentFrom =
      queued.findLast((steer) => steer.browserContext)?.browserContext ??
      this.sentFrom.get(conversationId)
    const messages = [
      ...(this.recordedRuns.get(conversationId)?.delivered ?? []),
      ...queued.map(({ id, text }) => ({ id, text })),
    ]
    if (messages.length === 0) return rest
    return { ...rest, messages, ...(sentFrom && { sentFrom }) }
  }

  /** Records what the user added to a run, so that a restart keeps it. */
  private recordRunMessages(conversationId: string): void {
    const recorded = this.recordedRuns.get(conversationId)
    if (!recorded) return
    recorded.progress = this.withRunMessages(conversationId, recorded.progress)
    void this.getRunStates()
      .updateProgress(conversationId, recorded.runId, recorded.progress)
      .catch((error) =>
        logger.warn('Failed to record a message for the run', {
          conversationId,
          error: error instanceof Error ? error.message : String(error),
        }),
      )
  }

  /** Moves messages from the queue to what the agent is given now. */
  private recordDelivered(
    conversationId: string,
    messages: readonly RunMessage[],
  ): void {
    this.recordedRuns.get(conversationId)?.delivered.push(...messages)
    this.recordRunMessages(conversationId)
  }

  /** The tabs a conversation's runs own now, with their current URLs. */
  private ownedRunTabs(
    conversationId: string,
    pages: readonly { tabId?: number; url?: string }[],
    signIns: ReadonlySet<number>,
  ): RunTab[] {
    const ownership = this.tabOwnership()
    const ids = ownership?.ownedBy(conversationOwnerId(conversationId)) ?? []
    return ids.flatMap((id) => {
      const url = pages.find((page) => page.tabId === id)?.url
      if (!url) return []
      const claim = ownership?.get(id)
      return [
        {
          id,
          url,
          ...(signIns.has(id) && { signIn: true as const }),
          ...(claim?.handedOver && { handedOver: true as const }),
          ...(claim?.fullAccess && { fullAccess: true as const }),
        },
      ]
    })
  }

  private browserSession(): Browser['session'] | undefined {
    // Tests may pass no browser, or one without a session.
    return (this.deps.browser as Partial<Pick<Browser, 'session'>> | undefined)
      ?.session
  }

  /**
   * Records which of a run's tabs the user has for a step such as signing in,
   * before they do it: that step moves the tab on to another page, by which a
   * restart meanwhile would no longer know it.
   */
  private noteSignIns(open: readonly AskUserRequest[]): void {
    for (const { kind, conversationId, page } of open) {
      if (kind !== 'takeover' || !conversationId) continue
      const recorded = this.recordedRuns.get(conversationId)
      if (!recorded || page?.tabId === undefined) continue
      if (recorded.signIns.has(page.tabId)) continue
      recorded.signIns.add(page.tabId)
      const [tab] = this.ownedRunTabs(
        conversationId,
        [page],
        recorded.signIns,
      ).filter(({ id }) => id === page.tabId)
      if (!tab) continue
      recorded.progress = {
        ...recorded.progress,
        tabs: [
          ...recorded.progress.tabs.filter(({ id }) => id !== tab.id),
          tab,
        ],
      }
      this.recordRunMessages(conversationId)
    }
  }

  private browserId(): string | undefined {
    return this.browserSession()?.protocol?.browserId?.()
  }

  private tabOwnership(): TabOwnership | undefined {
    const session = this.browserSession()
    return session ? tabOwnershipOf(session) : undefined
  }

  /**
   * The tab the user sent a message from and the tabs attached to it stay
   * usable for the chat (tab-ownership.ts, keepHandOver). A private one still
   * is only within reach of a message from its own window (private-tabs.ts).
   */
  private keepHandedTabs(
    conversationId: string,
    browserContext: BrowserContext | undefined,
  ): void {
    const session = this.browserSession()
    if (!session) return
    for (const tabId of grantedTabIds(session, browserContext)) {
      tabOwnershipOf(session).keepHandOver(
        tabId,
        conversationOwnerId(conversationId),
      )
    }
  }

  /**
   * Takes over the tabs that messages typed during a run were sent from, as
   * for any new message: each is handed to the chat, and the run goes on from
   * the last. Returns the messages as the agent reads them.
   */
  private takeSendingTabs(
    run: Pick<ResolvedAgentConfig, 'conversationId' | 'isScheduledTask'>,
    steers: readonly QueuedSteer[],
  ): string[] {
    return steers.map(({ text, browserContext }) => {
      // A scheduled run keeps to the page it was given.
      if (browserContext?.activeTab && !run.isScheduledTask) {
        this.sentFrom.set(run.conversationId, browserContext)
        this.keepHandedTabs(run.conversationId, browserContext)
      }
      return formatSentFrom(text, browserContext)
    })
  }

  /** The browser context for a turn that Roo starts itself. */
  private followUpContext(
    request: HydratedChatRequest,
  ): Promise<BrowserContext | undefined> {
    return refreshBrowserContext(
      this.deps.browser,
      movedTo(
        request.browserContext,
        this.sentFrom.get(request.conversationId),
      ),
    )
  }

  /**
   * Gives a resumed run back the tabs it owned before the restart. Ownership
   * lives in memory, so after a restart they read as the user's. A tab is
   * taken back only while it is still the same one (matchSavedTab), and never
   * from another agent that is working in it.
   */
  private reclaimRunTabs(
    record: RunStateRecord,
    pages: Parameters<typeof matchSavedTab>[1],
    sameBrowser: boolean,
    label: string,
  ): RunTab[] {
    const ownership = this.tabOwnership()
    if (!ownership) return []
    const caller = { id: conversationOwnerId(record.conversationId), label }
    const reclaimed: RunTab[] = []
    for (const tab of record.progress.tabs) {
      const page = matchSavedTab(tab, pages, sameBrowser)
      if (!page) continue
      const claim = ownership.get(tab.id)
      if (
        claim &&
        claim.ownerId !== caller.id &&
        !claim.mark &&
        ownership.isLive(claim)
      ) {
        continue
      }
      const { handedOver, fullAccess } = tab
      Object.assign(ownership.claim(tab.id, caller), {
        ...(handedOver && { handedOver }),
        ...(fullAccess && { fullAccess }),
      })
      reclaimed.push({ ...tab, url: page.url })
    }
    return reclaimed
  }

  /** What the user asked for in a turn whose message may be an internal note. */
  private userTextOf(request: HydratedChatRequest): string {
    return this.internalNotes.get(request)?.userText ?? request.message
  }

  /**
   * Before a run replaces the record of one that a restart interrupted and
   * that was not resumed, as when it could not be read then, saves what only
   * that record has: the messages the user sent.
   */
  private async keepInterruptedRun(
    request: HydratedChatRequest,
    resumption: RunResumption | undefined,
  ): Promise<void> {
    const { conversationId } = request
    if (!shouldPersist(request)) return
    if (!resumption && !this.settledRecords.has(conversationId)) {
      const isLeft = this.leftRuns?.has(conversationId) ?? true
      if (this.recoveryDone && !isLeft) return
      let record: RunStateRecord | undefined
      let kept = false
      try {
        record = await insist(() => this.getRunStates().get(conversationId))
        kept =
          record?.status !== 'running' ||
          (await this.saveRunMessages(record, true))
      } catch (error) {
        logger.warn('Failed to read an interrupted run', {
          conversationId,
          error: error instanceof Error ? error.message : String(error),
        })
      }
      if (!kept && (isLeft || record)) throw unreadableChatError()
    }
    this.settledRecords.add(conversationId)
  }

  /**
   * Whether the conversation is still saved: false once it was deleted,
   * undefined when the store cannot be read.
   */
  private async conversationExists(
    conversationId: string,
  ): Promise<boolean | undefined> {
    try {
      // Reads one column: a long chat is slow to read and parse whole.
      const mode =
        await this.getConversationStore().getAccessMode(conversationId)
      return mode !== undefined
    } catch {
      return undefined
    }
  }

  /**
   * Whether the saved conversation has the message an interrupted run works
   * on. Not only a finished step saves it: so does a turn that "steer now" cut
   * short, or one that failed before this try. Throws when that cannot be read.
   */
  private async isRequestSaved(record: RunStateRecord): Promise<boolean> {
    if (requestInHistory(record.progress)) return true
    const id = record.request.messageId
    if (typeof id !== 'string') return false
    const stored = await insist(() =>
      this.getConversationStore().get(record.conversationId),
    )
    return (
      stored?.messages.some((message) => holdsRequest(message, id)) ?? false
    )
  }

  /**
   * Resumes each run a restart interrupted, once, in its own conversation.
   *
   * Called after the server is listening and the browser is connected. A
   * settled or stopped run has no record, and neither has a deleted
   * conversation; a run whose conversation was deleted anyway (it had been
   * saved and is gone) is dropped without recreating it. Runs that are too
   * old, already resumed twice, or whose provider is gone are abandoned, with
   * a note in the conversation saying so.
   */
  async resumeInterruptedRuns(
    hydrate: RunRequestHydrator,
    now = Date.now(),
  ): Promise<RunRecoveryResult> {
    try {
      return await this.recoverInterruptedRuns(hydrate, now)
    } finally {
      this.recoveryDone = true
      // A run that goes on asks again itself; the other chats only get a note.
      await this.deps.browserMcp
        .tellAboutCutOffDownloads?.((conversationId, text) =>
          this.leaveNote(conversationId, text),
        )
        .catch((error) =>
          logger.warn(
            'Could not tell about downloads asked about earlier',
            anyErrorLog(error),
          ),
        )
    }
  }

  /** Adds a message from Roo to a saved chat; false when it is gone. */
  private async leaveNote(
    conversationId: string,
    text: string,
  ): Promise<boolean> {
    const stored = await this.getConversationStore().get(conversationId)
    if (!stored) return false
    await this.persistConversation({
      id: conversationId,
      messages: [
        ...closeUnfinishedToolParts(stored.messages),
        noticeMessage([{ text }]),
      ],
      targetType: stored.targetType,
      origin: stored.origin,
      agentId: stored.agentId,
      providerId: stored.providerId,
      modelId: stored.modelId,
    })
    return true
  }

  /**
   * Whether the last restart interrupted a run of this conversation that the
   * startup resume has not picked up yet. The resume waits for the extension
   * to reconnect, and a panel that asks in that window must not take the
   * conversation for gone (a first turn is not saved before its first step).
   */
  async isAwaitingResume(conversationId: string): Promise<boolean> {
    if (this.recoveryDone) return false
    if (this.conversationRuns.getSnapshot(conversationId)) return false
    const record = await this.getRunStates()
      .get(conversationId)
      .catch(() => undefined)
    return record?.status === 'running'
  }

  /**
   * Nothing is known then of what the chat has, so the run is not touched: its
   * record waits for the next start, or for the next message there.
   */
  private leaveRun(record: RunStateRecord, error: unknown): void {
    this.leftRuns?.add(record.conversationId)
    logger.warn('Leaving an interrupted run for later', {
      conversationId: record.conversationId,
      error: error instanceof Error ? error.message : String(error),
    })
  }

  /**
   * A conversation that was saved during the run and is gone now was
   * deleted: it must not come back as a resumed run or an abandon note. One
   * never saved was interrupted before its first step and is kept.
   */
  private async runsOfKnownChats(
    records: readonly RunStateRecord[],
    result: RunRecoveryResult,
  ): Promise<{ live: RunStateRecord[]; existing: Map<string, boolean> }> {
    const existing = new Map<string, boolean>()
    const live: RunStateRecord[] = []
    for (const record of records) {
      let exists: boolean
      try {
        const stored = await insist(() =>
          this.getConversationStore().get(record.conversationId),
        )
        exists = Boolean(stored)
      } catch (error) {
        this.leaveRun(record, error)
        continue
      }
      existing.set(record.conversationId, exists)
      if (!exists && record.progress.saved) {
        result.discarded.push(record.conversationId)
        logger.info('Dropping an interrupted run of a deleted conversation', {
          conversationId: record.conversationId,
        })
        await this.getRunStates()
          .finish(record.conversationId, record.runId)
          .catch(() => undefined)
        continue
      }
      live.push(record)
    }
    return { live, existing }
  }

  /**
   * Whether an interrupted run is still the record of its conversation, and
   * the conversation still exists when it did before. A message sent or the
   * chat deleted since the records were read replaces or removes the record.
   */
  private async interruptedRunStillWaiting(
    record: RunStateRecord,
    existed: boolean,
  ): Promise<boolean> {
    try {
      const current = await insist(() =>
        this.getRunStates().get(record.conversationId),
      )
      if (
        !current ||
        current.runId !== record.runId ||
        current.status !== 'running'
      ) {
        return false
      }
      if (existed) {
        const exists = await this.conversationExists(record.conversationId)
        if (exists === false) return false
      }
      return true
    } catch (error) {
      this.leaveRun(record, error)
      return false
    }
  }

  private async recoverInterruptedRuns(
    hydrate: RunRequestHydrator,
    now: number,
  ): Promise<RunRecoveryResult> {
    const result: RunRecoveryResult = {
      resumed: [],
      abandoned: [],
      discarded: [],
    }
    let records: RunStateRecord[]
    try {
      records = await insist(async () => {
        // Rows of settled runs from before they were deleted on settle.
        await this.getRunStates().deleteSettled()
        return this.getRunStates().listRunning()
      })
    } catch (error) {
      this.leftRuns = undefined
      logger.warn('Failed to read interrupted runs', {
        error: error instanceof Error ? error.message : String(error),
      })
      return result
    }
    const { live, existing } = await this.runsOfKnownChats(records, result)
    const plan = planRunRecovery(live, now)
    const abandon = async (record: RunStateRecord, reason: AbandonReason) => {
      result.abandoned.push({ conversationId: record.conversationId, reason })
      logger.info('Not resuming an interrupted run', {
        conversationId: record.conversationId,
        reason,
      })
      await hydrateGoal(record.conversationId)
      if (!this.conversationRuns.getSnapshot(record.conversationId)) {
        this.pauseFailedGoal(record.conversationId)
      }
      const saved = await this.saveRunMessages(record)
      // Only the record has them then, so it stays for the next start.
      if (!saved && record.progress.messages?.length) {
        this.leaveRun(record, 'Its messages could not be saved')
        return
      }
      // The same goes for a request that the note could not be saved with.
      if (!(await this.noteAbandonedRun(record, reason))) {
        this.leaveRun(record, 'Its note could not be saved')
        return
      }
      await insist(() =>
        this.getRunStates().finish(record.conversationId, record.runId),
      ).catch(() => undefined)
    }
    for (const { record, reason } of plan.abandon) await abandon(record, reason)

    const resumed = new Array<boolean>(plan.resume.length).fill(false)
    // A few at a time: one slow agent must not hold up the others, and many
    // interrupted chats must not start all their agents at once.
    const resumeLimit = 4
    let nextResume = 0
    const resumeRecord = async (record: RunStateRecord, index: number) => {
      if (
        this.conversationRuns.getSnapshot(record.conversationId)?.status ===
        'running'
      ) {
        return
      }
      const existed = existing.get(record.conversationId) === true
      // Answered or deleted while other runs were resumed.
      if (!(await this.interruptedRunStillWaiting(record, existed))) return
      const hydrated = await hydrate(record.request).catch(() => ({
        ok: false as const,
        reason: 'invalid_request' as const,
      }))
      if (!(await this.interruptedRunStillWaiting(record, existed))) return
      if (!hydrated.ok) {
        await abandon(record, hydrated.reason)
        return
      }
      const pages = await this.deps.browser.listPages().catch(() => undefined)
      if (!(await this.interruptedRunStillWaiting(record, existed))) return
      const customMcpServerNames = storedCustomMcpServerNames(record.request)
      const droppedAttachments = storedAttachmentNames(record.request)
      const hadSelectedText = storedHadSelectedText(record.request)
      const { browserId } = record.progress
      const sameBrowser =
        browserId !== undefined && browserId === this.browserId()
      const tabs = this.reclaimRunTabs(
        record,
        pages,
        sameBrowser,
        conversationTabGroup({
          ...hydrated.request,
          message: record.userRequest,
        }).title,
      )
      // Panels that showed the conversation follow the resumed run again,
      // while their tab still shows the page it showed (a tab id may name a
      // different tab after a browser restart).
      const panelTabs = (record.progress.panelTabs ?? []).flatMap((tab) => {
        const page = matchSavedTab(tab, pages, sameBrowser)
        return page ? [{ id: tab.id, url: page.url }] : []
      })
      const added = record.progress.messages ?? []
      const current = requestInProgress(record)
      const handOver = storedHandOver(record.request)
      let requestSaved: boolean
      try {
        requestSaved =
          (await this.saveRunMessages(record)) ||
          (await this.isRequestSaved(record))
      } catch (error) {
        this.leaveRun(record, error)
        return
      }
      if (!(await this.interruptedRunStillWaiting(record, existed))) return
      try {
        await hydrateGoal(record.conversationId)
        const mode = await this.savedAccessMode(record.conversationId)
        if (!(await this.interruptedRunStillWaiting(record, existed))) return
        // Nothing may wait between this check and the start of the run: a
        // pick made while runs are being resumed is newer than what was
        // saved.
        if (!this.accessModes.has(record.conversationId)) {
          if (mode === UNREADABLE_MODE) {
            this.standInForMode(
              record.conversationId,
              hydrated.request.accessMode,
            )
          } else {
            this.accessModes.set(
              record.conversationId,
              mode ?? hydrated.request.accessMode ?? 'full',
            )
          }
        }
        const request = followUpRequest(
          hydrated.request,
          resumeAfterRestartMessage(current.text, {
            droppedCustomMcpServers: customMcpServerNames,
            droppedAttachments,
            hadSelectedText,
            // Saved with the chat, but the agent may never have been given it.
            fullRequest: current.isLater || !requestInHistory(record.progress),
            added: current.added,
            handOver: current.isLater ? undefined : handOver,
            fullAccess: this.accessModes.get(record.conversationId) === 'full',
          }),
          browserContextForResume(
            movedTo(hydrated.request.browserContext, record.progress.sentFrom),
            pages,
            sameBrowser,
          ),
        )
        const requestId = this.markResumeNote(request, record, requestSaved)
        await this.startRun(request, undefined, {
          resumeCount: resumesInARow(record),
          startedAt: record.startedAt,
          userRequest: record.userRequest,
          requestId,
          progress: {
            saved:
              requestSaved ||
              record.progress.saved ||
              existing.get(record.conversationId) === true,
            // An existing conversation may hold only earlier turns.
            requestSaved,
            ...(added.length > 0 && { messages: added }),
            tabs,
            ...(panelTabs.length > 0 && { panelTabs }),
            // Resuming counts as activity, so a long task resumed now is
            // not judged by when it first started.
            lastStepAt: Date.now(),
          },
          customMcpServerNames,
          droppedAttachments,
          hadSelectedText,
          handOver,
        })
        // Unless the user has handed it to another chat since the start.
        for (const tabId of browserContextTabIds(request.browserContext)) {
          const ownership = this.tabOwnership()
          if (ownership?.isHandedOver(tabId)) continue
          ownership?.keepHandOver(
            tabId,
            conversationOwnerId(record.conversationId),
          )
        }
        resumed[index] = true
        logger.info('Resumed a run interrupted by a restart', {
          conversationId: record.conversationId,
          resumeCount: resumesInARow(record),
          reclaimedTabs: tabs.length,
        })
      } catch (error) {
        logger.warn('Failed to resume an interrupted run', {
          conversationId: record.conversationId,
          ...anyErrorLog(error),
        })
        await abandon(record, 'resume_failed')
      }
    }
    const workers = Array.from(
      { length: Math.min(resumeLimit, plan.resume.length) },
      async () => {
        while (nextResume < plan.resume.length) {
          const index = nextResume++
          await resumeRecord(plan.resume[index], index)
        }
      },
    )
    await Promise.all(workers)
    plan.resume.forEach((record, index) => {
      if (resumed[index]) result.resumed.push(record.conversationId)
    })
    return result
  }

  /**
   * Marks the message that resumes a run as a note of the server. Returns the
   * id of the user's request, if it is known.
   */
  private markResumeNote(
    request: HydratedChatRequest,
    record: RunStateRecord,
    requestSaved: boolean,
  ): string | undefined {
    const requestId =
      typeof record.request.messageId === 'string'
        ? record.request.messageId
        : undefined
    this.internalNotes.set(request, {
      // A run cut off before its first saved step, however many times it was
      // resumed since, left no message with the user's request; the note
      // carries it so it is still shown, once.
      metadata: requestSaved
        ? RUN_RESUMED_METADATA
        : {
            ...RUN_RESUMED_METADATA,
            request: record.userRequest,
            ...(requestId && { requestId }),
          },
      userText: requestInProgress(record).text,
    })
    const last = record.progress.messages?.at(-1)?.id ?? requestId
    if (requestSaved && last) this.takesOver.set(request, last)
    return requestId
  }

  /**
   * Puts what the user added to an interrupted run in the saved chat, where it
   * may not be yet, before anything else is done with the run. True when the
   * chat has it all, the run's request included. With nothing added, that
   * request is only saved if `alone`: the note of a resume carries it.
   */
  private async saveRunMessages(
    record: RunStateRecord,
    alone = false,
  ): Promise<boolean> {
    if (!record.progress.messages?.length && !alone) return false
    const { conversationId } = record
    const target = record.request.target as
      | { type?: SaveConversationInput['targetType']; agentId?: string }
      | undefined
    try {
      const stored = await insist(() =>
        this.getConversationStore().get(conversationId),
      )
      // Deleted since, so it must not come back.
      if (!stored && record.progress.saved) return true
      const { targetType = 'browseros', agentId } = target?.type
        ? { targetType: target.type, agentId: target.agentId }
        : (stored ?? {})
      const missing = missingRunMessages(record, stored?.messages ?? [])
      if (missing.length === 0) return true
      const own = stored
        ? ownMessages(stored, historyOwner(targetType, agentId))
        : []
      await this.persistConversation({
        id: conversationId,
        messages: [...own, ...missing],
        targetType,
        origin: stored?.origin,
        agentId,
        providerId: stored?.providerId,
        modelId: stored?.modelId,
      })
      const saved = await insist(() =>
        this.getConversationStore().get(conversationId),
      )
      return missingRunMessages(record, saved?.messages ?? []).length === 0
    } catch (error) {
      logger.warn('Failed to save the messages of an interrupted run', {
        conversationId,
        error: error instanceof Error ? error.message : String(error),
      })
      return false
    }
  }

  /**
   * Leaves a visible note in a conversation whose run was not resumed, after
   * its request. False when that could not be saved.
   */
  private async noteAbandonedRun(
    record: RunStateRecord,
    reason: AbandonReason,
  ): Promise<boolean> {
    const { conversationId } = record
    try {
      const stored = await insist(() =>
        this.getConversationStore().get(conversationId),
      )
      const interrupted = recordedAccessMode(record)
      const target = record.request.target as
        | { type?: SaveConversationInput['targetType']; agentId?: string }
        | undefined
      // A run interrupted before its first step was never saved; its request
      // is kept with the note so the conversation still shows what was asked.
      const history = stored ? closeUnfinishedToolParts(stored.messages) : []
      const missing = missingRunMessages(record, history)
      if (!stored && missing.length === 0) {
        missing.push({
          id: crypto.randomUUID(),
          role: 'user',
          parts: [{ type: 'text', text: record.userRequest }],
        })
      }
      const saved = await this.persistConversation({
        id: conversationId,
        messages: [
          ...history,
          ...missing,
          runAbandonedMessage(reason, requestInProgress(record).text),
        ],
        targetType: stored?.targetType ?? target?.type ?? 'browseros',
        origin: stored?.origin,
        agentId: stored?.agentId ?? target?.agentId,
        providerId: stored?.providerId,
        modelId: stored?.modelId,
        accessMode:
          stored?.accessMode && interrupted
            ? narrowerAccessMode(stored.accessMode, interrupted)
            : (stored?.accessMode ?? interrupted),
      })
      // A run that failed to start left its panel routed here with no
      // transcript; give it the history and note that were just saved.
      if (saved) {
        const snapshot = this.conversationRuns.getSnapshot(conversationId)
        if (snapshot?.status === 'failed' && snapshot.messages.length === 0) {
          const now = await this.getConversationStore()
            .get(conversationId)
            .catch(() => undefined)
          if (now) {
            this.conversationRuns.updateMessages(
              conversationId,
              snapshot.runId,
              now.messages,
            )
          }
        }
      }
      return saved
    } catch (error) {
      logger.warn('Failed to note an abandoned run', {
        conversationId,
        error: error instanceof Error ? error.message : String(error),
      })
      return false
    }
  }

  private getAcpAgentStore(): Pick<AcpAgentStore, 'get'> {
    this.acpAgentStore ??= new DbAcpAgentStore()
    return this.acpAgentStore
  }

  private getAcpRuntime(): AcpRuntimePort {
    this.acpRuntime ??= new AcpAgentRuntime({
      serverPort: this.deps.serverPort,
      resourcesDir: this.deps.resourcesDir,
    })
    if (!this.backgroundRepliesAttached) {
      this.backgroundRepliesAttached = true
      this.acpRuntime.subscribeBackgroundReplies?.((reply) => {
        void this.showLateReply(reply)
      })
    }
    return this.acpRuntime
  }

  private getConversationStore(): ChatConversationStore {
    this.conversationStore ??= new DbConversationStore()
    return this.conversationStore
  }

  private getMemory(): Pick<MemoryService, 'retrieve' | 'learn'> {
    this.memoryService ??=
      this.deps.memory ??
      new MemoryService({
        rooId: this.deps.rooId,
        conversationExists: async (id) =>
          (await this.conversationExists(id)) !== false,
      })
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
    request: {
      conversationId: string
      accessMode?: ChatAccessMode
      message?: string
      persist?: boolean
      historyMode?: 'local' | 'cloud'
      isScheduledTask?: boolean
      memoryEnabled?: boolean
    },
    browserContext: BrowserContext | undefined,
    workingDirectory: string | undefined,
  ): BrowserToolLease {
    // The page rules compare it with real paths.
    const workspaceDir = workingDirectory && expandHome(workingDirectory)
    // A conversation keeps one token until it is deleted, whichever agent is
    // picked. The runtime keeps the process of an agent the user switched away
    // from, and that process only knows the token it was started with: a new
    // token would leave it without tools once the user switches back. The
    // browser context is refreshed in place.
    // The access mode rides along the same way; it gates mode-dependent
    // server tools such as mac_apps (server-tools.ts).
    // Unset means Full access, as in the ACP session policy (acp-agent-policy).
    // A mode picked while this turn was being prepared is newer than its own.
    const turn = {
      accessMode:
        this.accessModes.get(request.conversationId) ??
        request.accessMode ??
        'full',
      workspaceDir,
      memoryAllowed: this.shouldUseMemory(request),
    }
    const existing = this.acpToolLeases.get(request.conversationId)
    if (existing) {
      existing.lease.updateBrowserContext(browserContext)
      existing.lease.updateTurn?.(turn)
      return existing.lease
    }

    const outputFileAccess = this.newOutputFileAccess(request.conversationId)
    const lease = this.deps.browserMcp.createLease({
      conversationId: request.conversationId,
      readOnly: false,
      outputFileAccess,
      browserContext,
      source: 'acp',
      accessMode: turn.accessMode,
      workspaceDir,
      memoryAllowed: turn.memoryAllowed,
    })
    this.acpToolLeases.set(request.conversationId, { lease, outputFileAccess })
    return lease
  }

  /**
   * Best-effort: a persistence failure must not fail an already-streamed turn.
   * It is tried again shortly after, because no later save may come. Returns
   * whether it was saved.
   */
  /**
   * Takes out the half text a reply starts over from. An earlier save may hold
   * it, so the next one names what is gone.
   */
  private joinHalfReply(
    conversationId: string,
    messages: UIMessage[],
    noteId: string,
  ): UIMessage[] {
    const whole = withoutHalfReply(messages, noteId)
    const kept = new Set(whole.map(({ id }) => id))
    this.nameRemoved(
      conversationId,
      messages.map(({ id }) => id).filter((id) => !kept.has(id)),
    )
    return whole
  }

  /** The store keeps what a save lacks, unless that save names it. */
  private nameRemoved(conversationId: string, ids: readonly string[]): void {
    if (ids.length === 0) return
    const earlier = this.removedMessages.get(conversationId) ?? []
    this.removedMessages.set(conversationId, new Set([...earlier, ...ids]))
  }

  private async persistConversation(
    input: SaveConversationInput,
  ): Promise<boolean> {
    const save = Symbol()
    this.latestSaves.set(input.id, save)
    for (const wait of SHORT_WAITS_MS) {
      if (await this.trySave(input)) return true
      await Bun.sleep(wait)
      // A newer save has more, and a chat deleted since must not come back.
      if (this.latestSaves.get(input.id) !== save) return false
    }
    return await this.trySave(input)
  }

  private async trySave(input: SaveConversationInput): Promise<boolean> {
    const owner = historyOwner(input.targetType, input.agentId)
    if (
      this.historyOwners.get(input.id) !== owner &&
      !(await this.readSharedHistory(input.id, owner))
    ) {
      // Saving now could erase what is there; the next save has this turn too.
      return false
    }
    // Nothing is left to save then.
    if (this.deletedConversations.has(input.id)) return true
    const { messages: _messages, ...savedAs } = input
    this.savedAs.set(input.id, savedAs)
    const removed = this.removedMessages.get(input.id)
    const messages = [...this.fullTranscript(input.id, input.messages)]
    try {
      await this.getConversationStore().save({
        ...input,
        messages,
        ...(removed && { removes: [...removed] }),
        // A mode that could not be read stays as it is.
        accessMode: this.unreadModes.has(input.id)
          ? undefined
          : (this.accessModes.get(input.id) ?? input.accessMode),
      })
      if (this.removedMessages.get(input.id) === removed) {
        this.removedMessages.delete(input.id)
      }
      const unsaved = this.unsaved.get(input.id)
      const ids = new Set(messages.map((message) => message.id))
      if (
        unsaved?.owner === owner ||
        unsaved?.messages.every(({ id }) => ids.has(id) || removed?.has(id))
      ) {
        this.unsaved.delete(input.id)
      }
      return true
    } catch (error) {
      if (!this.deletedConversations.has(input.id)) {
        this.unsaved.set(input.id, {
          owner,
          messages: withSavedBy({ ...input, messages }),
        })
        // Another agent took over meanwhile: it reads the chat again.
        if (this.historyOwners.get(input.id) !== owner) {
          this.historyOwners.delete(input.id)
        }
      }
      logger.warn('Failed to persist conversation history', {
        conversationId: input.id,
        error: error instanceof Error ? error.message : String(error),
      })
      return false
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
      // Only reuse what this agent saved; the in-memory key is agent-scoped, so
      // a shared conversationId must not cross agents.
      const own = stored ? ownMessages(stored, agentId) : []
      // The message sent now does not make it a chat the client knows better.
      const isOnlyNew =
        this.newRequests.has(request) &&
        own.every((message) => message.id === request.messageId)
      if (own.length > 0 && !isOnlyNew) return closeUnfinishedToolParts(own)
    } catch (error) {
      logger.warn('Failed to load ACP display history', {
        conversationId: request.conversationId,
        error: error instanceof Error ? error.message : String(error),
      })
      // This history lacks what is saved, so the next save reads that first.
      this.historyOwners.delete(request.conversationId)
    }
    return [...this.clientHistory(request)]
  }

  /**
   * What a model provider's own history in this chat is. Throws when it cannot
   * be read. Only what model providers saved: a conversationId shared with an
   * ACP agent must not bleed its history into the Roo agent.
   */
  private async savedOwnHistory(
    request: HydratedRooChatRequest,
  ): Promise<UIMessage[]> {
    if (!shouldPersist(request)) return []
    return await this.savedMessagesOf(
      request.conversationId,
      historyOwner('browseros'),
    )
  }

  /**
   * The browser context a conversation starts with. A scheduled run works on a
   * page of its own in the background instead of the user's tab; `pageId` is
   * that page, for the caller to close when the run is over.
   */
  private async initialBrowserContext(request: {
    conversationId: string
    isScheduledTask?: boolean
    browserContext?: BrowserContext
  }): Promise<{ pageId?: number; browserContext?: BrowserContext }> {
    const browserContext = await resolveBrowserContextPageIds(
      this.deps.browser,
      request.browserContext,
    )
    if (!request.isScheduledTask) return { browserContext }
    let pageId: number
    try {
      pageId = await this.deps.browser.newPage('about:blank', {
        background: true,
      })
    } catch (error) {
      logger.warn(
        'Failed to create scheduled page, using default browser context',
        { error: error instanceof Error ? error.message : String(error) },
      )
      return { browserContext }
    }
    let windowId: number | undefined
    // A TabSchema id is a Chrome tab id, not Roo's page id; panels and
    // tab ownership key on it.
    let tabId: number | undefined
    try {
      const page = (await this.deps.browser.listPages()).find(
        (each) => each.pageId === pageId,
      )
      windowId = page?.windowId
      tabId = page?.tabId
    } catch (error) {
      logger.warn('Failed to look up scheduled page metadata', {
        conversationId: request.conversationId,
        pageId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
    logger.info('Created background page for scheduled task', {
      conversationId: request.conversationId,
      pageId,
      windowId,
    })
    return {
      pageId,
      browserContext: {
        ...browserContext,
        windowId,
        selectedTabs: undefined,
        tabs: undefined,
        activeTab: {
          id: tabId ?? pageId,
          pageId,
          url: 'about:blank',
          title: 'Scheduled Task',
        },
      },
    }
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
    skipMcpServers: string[],
    abortSignal: AbortSignal,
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
      session.outputFileAccess ??
      this.newOutputFileAccess(request.conversationId)
    const { agent, browserToolLease } = await this.createRooAgent(
      agentConfig,
      browserContext,
      outputFileAccess,
      { lastUsedPageId: session.agent.lastUsedPageId, skipMcpServers },
    )
    if (
      abortSignal.aborted &&
      this.deps.sessionStore.has(request.conversationId)
    ) {
      // Stopped meanwhile, and the chat went on with a session of its own.
      browserToolLease.revoke()
      await agent.dispose()
      abortSignal.throwIfAborted()
    }
    session.mcpServerRetry?.rebuilt(agent.missingMcpServers)
    const newSession: AgentSession = {
      agent,
      browserToolLease,
      scheduledPageId: session.scheduledPageId,
      browserContext,
      mcpServerKey,
      mcpServerRetry: session.mcpServerRetry,
      workingDir: request.userWorkingDir,
      accessMode: agentConfig.accessMode ?? 'full',
      modelConfig: sessionModelConfig(agentConfig),
      promptConfig: sessionPromptConfig(agentConfig),
      outputFileAccess,
    }
    newSession.agent.messages = previousMessages
    const { contextWindowSize } = newSession.modelConfig ?? {}
    if (
      isDeepStrictEqual(
        session.modelConfig && { ...session.modelConfig, contextWindowSize },
        newSession.modelConfig,
      )
    ) {
      newSession.ownReplies = session.ownReplies
    }
    // Kept after a Stop too: it may be the only copy of an incognito chat.
    this.deps.sessionStore.set(request.conversationId, newSession)
    abortSignal.throwIfAborted()
    return newSession
  }

  /** Mints the capability before constructing the loopback MCP client. */
  private async createRooAgent(
    agentConfig: ResolvedAgentConfig,
    browserContext: BrowserContext | undefined,
    outputFileAccess: BrowserOutputFileAccess,
    replacing: Pick<AiSdkAgentConfig, 'lastUsedPageId' | 'skipMcpServers'> = {},
  ): Promise<{ agent: AiSdkAgent; browserToolLease: BrowserToolLease }> {
    const browserToolLease = this.deps.browserMcp.createLease({
      conversationId: agentConfig.conversationId,
      // One mode: the panel never selects the read-only catalogue.
      readOnly: false,
      outputFileAccess,
      browserContext,
      source: 'chat',
      // A mode or folder change rebuilds the session, and this lease with it.
      accessMode: agentConfig.accessMode ?? 'full',
      workspaceDir: agentConfig.workingDir,
    })
    try {
      const agent = await AiSdkAgent.create({
        resolvedConfig: agentConfig,
        serverPort: this.deps.serverPort,
        browserToolLeaseToken: browserToolLease.token,
        browserContext,
        rooId: this.deps.rooId,
        aiSdkDevtoolsEnabled: this.deps.aiSdkDevtoolsEnabled,
        outputFileAccess,
        hidesPrivateWindow: async () =>
          (await browserToolLease.hidesPrivateWindow?.()) === true,
        ...replacing,
        // Steering queue for this conversation. The agent drains it at each
        // model step, so a message typed mid-run reaches the model immediately.
        // The drained text is also recorded on the session so it can be merged
        // into durable history when the turn ends. While a "steer now" is
        // landing it drains nothing: the queue is the next turn's message,
        // and folding it into the interrupted turn would leave it unanswered.
        drainSteers: () => this.drainSteers(agentConfig),
        retryRequest: async (error, signal) => {
          const failure = passingFailure(
            streamErrorText(error, { provider: agentConfig.provider }),
          )
          return (
            failure !== undefined &&
            this.waitForProvider(
              agentConfig,
              agentConfig.baseUrl,
              failure,
              signal,
            )
          )
        },
      })
      return { agent, browserToolLease }
    } catch (error) {
      browserToolLease.revoke()
      throw error
    }
  }

  private drainSteers(
    run: Pick<ResolvedAgentConfig, 'conversationId' | 'isScheduledTask'>,
  ): string[] {
    const { conversationId } = run
    const queued = this.conversationRuns.queuedSteers(conversationId)
    if (this.conversationRuns.takeSteers(conversationId).length === 0) return []
    const before = this.sentFrom.get(conversationId)
    const told = this.takeSendingTabs(run, queued)
    const messages = queued.map(({ id, text }) => ({ id, text }))
    this.recordDelivered(conversationId, messages)
    const live = this.deps.sessionStore.get(conversationId)
    if (live) {
      live.steered ??= []
      live.steered.push(...messages)
      const sentFrom = this.sentFrom.get(conversationId)
      if (sentFrom !== before) {
        live.browserContext = movedTo(live.browserContext, sentFrom)
        live.browserToolLease.updateBrowserContext(live.browserContext)
      }
    }
    actionCacheRecorder.mixIn(conversationId)
    // Only the new ones: the SDK carries earlier steps' prompts forward,
    // so returning the whole set would repeat each instruction.
    return told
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

function isOnThisComputer(baseUrl: string | undefined): boolean {
  if (!baseUrl || !URL.canParse(baseUrl)) return false
  return /^(localhost|127\..*|\[::1\]|0\.0\.0\.0)$/.test(
    new URL(baseUrl).hostname,
  )
}

/** The context window a model turned out to have. */
interface ModelWindow {
  model: string
  tokens: number
}

/** A chat being shortened because its model refused it. */
interface Shortening {
  times: number
  /** The window in use before the first refusal. */
  before?: ModelWindow
}

function modelOf(request: HydratedChatRequest): string {
  const { target } = request
  return JSON.stringify([
    'providerId' in target ? target.providerId : target.agentId,
    'model' in request ? request.model : undefined,
  ])
}

const RUN_RESUMED_METADATA: RunResumedMetadata = { runResumed: true }
const TURN_CONTINUED_METADATA: TurnContinuedMetadata = { turnContinued: true }
const ACCESS_MODE_CHANGED_METADATA: AccessModeChangedMetadata = {
  accessModeChanged: true,
}
const GOAL_CONTINUED_METADATA: GoalContinuedMetadata = { goalContinued: true }

/** What an interrupted run was asked that the chat's messages do not hold. */
function missingRunMessages(
  { runId, request, userRequest, progress }: RunStateRecord,
  messages: readonly UIMessage[],
): UIMessage[] {
  const asked: UIMessage[] = []
  let earlier: string | undefined
  // Records from before message ids were saved still hold their request.
  const requestId =
    typeof request.messageId === 'string'
      ? request.messageId
      : `run-${runId}-request`
  earlier = requestId
  if (!requestInHistory(progress)) {
    asked.push({
      id: requestId,
      role: 'user',
      parts: [{ type: 'text', text: userRequest }],
    })
  }
  for (const { id, text } of progress.messages ?? []) {
    asked.push({
      id,
      role: 'user',
      ...(earlier && {
        metadata: { takesOver: earlier } satisfies TakesOverMetadata,
      }),
      parts: [{ type: 'text', text }],
    })
    earlier = id
  }
  return asked.filter(
    ({ id }) => !messages.some((message) => holdsRequest(message, id)),
  )
}

/** Carries an intentional HTTP result through the run's stream factory. */
class ChatRequestError extends Error {
  constructor(
    readonly response: Response,
    message = `Chat request failed with status ${response.status}`,
  ) {
    super(message)
    this.name = 'ChatRequestError'
  }
}

/** Tells the user that nothing was started, so Try again is safe. */
function unreadableChatError(): ChatRequestError {
  const error: ChatError = {
    code: 'unknown',
    title: 'Couldn’t open this chat',
    message:
      'Roo couldn’t read what is saved in this chat, so nothing was sent to the agent. Your messages are safe. Please try again.',
    retryable: true,
  }
  return new ChatRequestError(
    Response.json({ error }, { status: 503 }),
    error.message,
  )
}

/** The mode of a chat whose record could not be read: not known, not none. */
export const UNREADABLE_MODE = 'unreadable'

type SavedAccessMode =
  | ChatAccessMode
  | null
  | undefined
  | typeof UNREADABLE_MODE

/** Before a read or save that failed is tried again. */
const SHORT_WAITS_MS = [10, 100]

/** For what nobody can press Try again for, as at a start of the server. */
async function insist<T>(attempt: () => Promise<T>): Promise<T> {
  for (const wait of SHORT_WAITS_MS) {
    try {
      return await attempt()
    } catch {
      await Bun.sleep(wait)
    }
  }
  return await attempt()
}

/** Saved messages with what a failed save has more, each in its place. */
function withUnsaved(
  saved: readonly UIMessage[],
  unsaved: readonly UIMessage[],
): UIMessage[] {
  const messages = [...saved]
  let next = 0
  for (const message of unsaved) {
    const index = messages.findIndex(({ id }) => id === message.id)
    if (index < 0) messages.splice(next, 0, message)
    else messages[index] = message
    next = (index < 0 ? next : index) + 1
  }
  return messages
}

function isRefused(message: UIMessage): boolean {
  return unansweredReason(message) === 'refusedBeforeStart'
}

/** The names of the files a request brings, for a note about it. */
function acpPromptWithGoal(
  promptBase: string,
  goal: GoalState | undefined,
  accessMode: string | undefined,
  continuing = false,
): string {
  if (!goal) return promptBase
  const manual = accessMode === 'manual' ? `\n\n${GOAL_MANUAL_RULE}` : ''
  const continuation = continuing ? `${GOAL_CONTINUE_MESSAGE}\n\n` : ''
  return `${promptBase}\n\n${continuation}<goal>\n${goal.text}\n\nKeep working on this goal until it is achieved and verified. Do not end the turn with a plan, a progress update, or a partial result. When the outcome exists and you have checked it, end your final message with "GOAL_COMPLETE: <one line summary>". If something only the user can resolve stops you, end with "GOAL_BLOCKED: <exactly what you need>".${manual}\n</goal>`
}

function fileNames(request: HydratedChatRequest): string[] {
  return (request.attachments ?? []).map(
    ({ name, mediaType }) => name || mediaType,
  )
}

/** The files of a saved message, as a request brings them. */
function attachmentsOf(message: UIMessage): ChatRequest['attachments'] {
  return partsOf(message)
    .filter((part) => part.type === 'file')
    .map((part) => ({
      mediaType: part.mediaType,
      data: part.url,
      name: part.filename,
    }))
}

/**
 * A late answer as a run of its own. The run stays a moment after it: open
 * views hear that a run has started and only then ask for it, and they show
 * nothing of one that is over by then.
 */
function lateReplyStream(
  messageId: string,
  text: string,
  viewMs: number,
  /** Given what ends the run before its time. */
  onOpen: (end: () => void) => void,
): ReadableStream<UIMessageChunk> {
  let timer: ReturnType<typeof setTimeout>
  return new ReadableStream<UIMessageChunk>({
    start(controller) {
      const id = crypto.randomUUID()
      controller.enqueue({
        type: 'start',
        messageId,
        messageMetadata: LATE_REPLY_METADATA,
      })
      controller.enqueue({ type: 'text-start', id })
      controller.enqueue({ type: 'text-delta', id, delta: text })
      controller.enqueue({ type: 'text-end', id })
      controller.enqueue({ type: 'finish', finishReason: 'stop' })
      timer = setTimeout(() => controller.close(), viewMs)
      onOpen(() => {
        clearTimeout(timer)
        try {
          controller.close()
        } catch {
          // Stopped meanwhile.
        }
      })
    },
    cancel: () => clearTimeout(timer),
  })
}

/** A reply without text of its own, open for as long as `work` takes. */
function aroundWork(work: () => Promise<void>): ReadableStream<UIMessageChunk> {
  let started = false
  return new ReadableStream<UIMessageChunk>(
    {
      // Read one at a time: what `work` says must come after the start.
      async pull(controller) {
        if (!started) {
          started = true
          controller.enqueue({ type: 'start' })
          return
        }
        await work()
        controller.enqueue({ type: 'finish' })
        controller.close()
      },
    },
    { highWaterMark: 0 },
  )
}

/** The latest assistant prose, which is what memory extraction reads. */
function lastAssistantText(messages: UIMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message?.role !== 'assistant') continue
    return partsOf(message)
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

/**
 * What a new run records before its first step: the tab whose panel sent it,
 * with its page, so a restart before any step was saved still routes the
 * resumed run back to that panel.
 */
function initialRunProgress(request: HydratedChatRequest): RunProgress {
  const tab = request.browserContext?.activeTab
  return {
    ...EMPTY_RUN_PROGRESS,
    requestSaved: false,
    ...(tab?.url && { panelTabs: [{ id: tab.id, url: tab.url }] }),
  }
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

/** Applies a turn's `/goal` change: a string sets it, `null` clears it. */
/** The mode an interrupted run was in; none for a settled or damaged record. */
function recordedAccessMode(
  record: RunStateRecord | undefined,
): ChatAccessMode | undefined {
  return record?.status === 'running'
    ? ChatAccessModeSchema.safeParse(record.request.accessMode).data
    : undefined
}

function applyRequestGoal(request: HydratedChatRequest): void {
  if (request.goal === null) {
    clearGoal(request.conversationId)
  } else if (typeof request.goal === 'string' && request.goal.length > 0) {
    setGoal(request.conversationId, request.goal, {
      persist: shouldPersist(request),
    })
  }
}
