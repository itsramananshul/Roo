/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  type AcpxAgentStart,
  AcpxError,
  type AcpxProvider,
  type AcpxProviderSettings,
  createAcpxProvider,
} from '@roo/acpx-ai-provider'
import type { ChatAccessMode } from '@roo/shared/schemas/agent'
import type { BrowserContext } from '@roo/shared/schemas/browser-context'
import {
  type AcpProcessLifecycle,
  type AcpSessionRecord,
  type AcpSessionStore,
  createFileSessionStore,
  isRequestedModelUnsupportedError,
} from 'acpx/runtime'
import {
  convertToModelMessages,
  createUIMessageStream,
  type FileUIPart,
  type ModelMessage,
  stepCountIs,
  streamText,
  type UIMessage,
  type UIMessageChunk,
  type UIMessageStreamWriter,
} from 'ai'
import {
  formatAttachmentsForPrompt,
  prepareAttachments,
} from '../../../agent/attachments'
import { partsOf } from '../../../agent/message-validation'
import { latestUserTurn } from '../../../agent/steering'
import { getDataDir } from '../../data-dir'
import { logger } from '../../logger'
import { guardOutput } from '../../output-guard'
import type { AcpAgentDefinition } from '../agent-types'
import { addSpawnEnv } from '../host-acp/launcher'
import { deriveAcpSessionKey } from '../storage/acp-agent-store'
import { type AcpAgentPolicy, buildAcpAgentPolicy } from './acp-agent-policy'
import { errorChain, markAgentError, markAgentErrors } from './agent-errors'
import { AgentPermissions, type AgentPermissionTurn } from './agent-permissions'
import {
  type AcpBackgroundReply,
  agentConversationText,
  ObservedAcpSessionStore,
} from './background-replies'
import {
  forgetOpenCodeStarts,
  type OpenCodeAsking,
  startOpenCodeAsking,
} from './opencode-asking'
import { RooAgentError } from './roo-agent-error'
import { ensureAcpWorkspace } from './roo-instructions'
import { shortenHistory } from './shorten-history'
import {
  agentErrorLog,
  describeStartFailure,
  isAccountFailure,
  isSignedOut,
  isStartFailure,
  type StartFailureContext,
  signedOutMessage,
} from './start-failure'
import { describeTurnFailure } from './turn-failure'
import { UnsavedSessionStore } from './unsaved-session-store'

export interface AcpAgentRuntimeOptions {
  serverPort: number
  resourcesDir?: string | null
  rooDir?: string
  stateDir?: string
  idleTimeoutMs?: number
  /** Most idle agent processes kept alive; see MAX_IDLE_ACP_SESSIONS. */
  maxIdleSessions?: number
  /** Silence before a stalled agent is nudged; see ACP_STALL_TIMEOUT_MS. */
  stallTimeoutMs?: number
  /** Time a cancelled agent gets to stop; see ACP_CANCEL_GRACE_MS. */
  cancelGraceMs?: number
  /** Start-up time before a CLI is restarted; see ACP_SETUP_STALL_MS. */
  setupStallMs?: number
  createProvider?: (settings: AcpxProviderSettings) => AcpxProvider
  permissions?: AgentPermissions
}

export interface AcpAgentStreamInput {
  agent: AcpAgentDefinition
  conversationId: string
  browserToolLeaseToken: string
  readOnly: boolean
  /** Autonomy for this turn. Defaults to `full`. */
  accessMode?: ChatAccessMode
  /** False keeps the session's record, which holds the chat, off the disk. */
  persist?: boolean
  /** Who answers what the agent asks; by default the mode above decides. */
  permissions?: AgentPermissionTurn
  messages: UIMessage[]
  browserContext?: BrowserContext
  /**
   * A scheduled run. The caller ends its session with `discard`, so between
   * its turns it never takes the place of a chat's warm session.
   */
  scheduled?: boolean
  abortSignal?: AbortSignal
  /**
   * Called right before the first prompt of this turn is sent. An earlier turn
   * that was cancelled has ended by then, or its process was restarted.
   */
  onAgentReady?: () => void
  onFinish?: (result: {
    messages: UIMessage[]
    isAborted: boolean
  }) => Promise<void> | void
}

/**
 * Everything needed to start the agent process before a turn exists. It is the
 * stream input without messages, since a warm-up never prompts the agent.
 */
export type AcpAgentWarmInput = Omit<
  AcpAgentStreamInput,
  'messages' | 'onAgentReady' | 'onFinish' | 'permissions'
>

interface ActiveAcpSession {
  provider: AcpxProvider
  policyFingerprint: string
  /** Where acpx keeps this session's record: on disk, or only in memory. */
  store: AcpSessionStore
  hasHistory: boolean
  /** Sent with the next message; cleared once a turn has carried it. */
  promptInstructions?: string
  idleTimer: ReturnType<typeof setTimeout> | null
  /** Live agent processes of this session, from acpx's spawn/exit hooks. */
  pids: Set<number>
  /** Aborted when Roo gives up on the agent: acpx starts no process for it. */
  givenUp: AbortController
  /**
   * Set while a cancelled turn is still unwinding, or the settings of a turn
   * are being applied. The agent may never acknowledge the cancel; until this
   * settles the session must not be reused, because acpx queues the next
   * request behind the stuck one.
   */
  unwinding?: Promise<void>
  /** The reasoning effort this live session last accepted, to reset it. */
  appliedEffort?: { key: string; value: string }
}

/** A session being started for a turn or a warm-up. */
interface PendingSetup {
  /** Settles (never rejects) when the setup ends. */
  done: Promise<void>
  /** Stop gave up on it: whatever it starts is closed, not kept. */
  abandoned: boolean
  /** Aborted with `abandoned`, so a CLI still starting is stopped at once. */
  stop: AbortController
}

function newSetup(): PendingSetup {
  return {
    done: Promise.resolve(),
    abandoned: false,
    stop: new AbortController(),
  }
}

function abandon(setup: PendingSetup): void {
  setup.abandoned = true
  setup.stop.abort(new DOMException('ACP setup was stopped', 'AbortError'))
}

/** What one turn's attempts share: its input, session and recovery. */
interface AcpTurnContext {
  input: AcpAgentStreamInput
  sessionKey: string
  /** What a session that does not have the chat yet is given. */
  chat: UIMessage[]
  session: () => ActiveAcpSession
  prepare: () => Promise<void>
  /** Makes the next session a new one, without what this one was sent. */
  startOver: () => Promise<void>
  recover: (error: unknown) => Promise<void>
  canRecover: (error: unknown) => boolean
  /** Tells which error the text shown to the user stands for. */
  onShown: (text: string, error: unknown) => void
}

// ACP processes stay warm for as long as the app runs. There is no idle
// deadline: resuming a conversation must never pay a cold start, and a closed
// session loses the CLI's own context. `idleTimeoutMs` remains overridable for
// tests that need deterministic teardown.
const DEFAULT_IDLE_TIMEOUT_MS = 0

/** Quiet after a late ACP reply update before it is shown as a new message. */
const BACKGROUND_REPLY_DEBOUNCE_MS = 400

/**
 * Resource bound on warm agent processes that are not running a turn.
 *
 * With no idle deadline, every conversation that ever ran an ACP agent would
 * otherwise keep its CLI process (and its memory) until the conversation is
 * deleted. Past this count the least recently used idle session is closed.
 * Closing keeps acpx's persistent record, so the next message to that
 * conversation resumes the CLI session (or, if the CLI cannot resume, reseeds
 * it from the saved history) instead of losing context. A session with a turn
 * in flight, or one being warmed, is never evicted.
 */
const MAX_IDLE_ACP_SESSIONS = 6

/**
 * How long an agent may go without any output while no tool call of its own
 * is open before Roo nudges it.
 *
 * An agent process can stay alive but stop talking: its provider stream
 * stalled, or it lost track of the prompt. The turn then shows as running
 * forever. This is not a deadline on work: a tool call the agent reported
 * as running (a build, a browser wait, `ask_user`) holds the watchdog off for
 * as long as it takes, and every chunk of text or reasoning resets it. When
 * it fires, the agent is asked to stop the stalled step (ACP session/cancel)
 * and is sent a message to continue; one that ignores the cancel is
 * restarted and resumed. Nothing the agent did is lost.
 */
export const ACP_STALL_TIMEOUT_MS = 5 * 60_000

/**
 * How long an agent gets to acknowledge a cancel (Stop, "steer now", or a
 * stall nudge) before its process is restarted. acpx itself waits 2.5 s for
 * an interrupted prompt; an agent that has not ended its prompt by now is
 * not going to.
 */
export const ACP_CANCEL_GRACE_MS = 5_000

/**
 * Consecutive stall recoveries without any output in between before the
 * turn ends with an error. Each one costs the user a stall window, so a
 * CLI that never answers is reported instead of nudged forever.
 */
export const ACP_MAX_STALL_RECOVERIES = 3

/** The message that resumes an agent after a stalled step was interrupted. */
export const ACP_STALL_CONTINUE_MESSAGE =
  'Roo interrupted your previous step because you produced no output for several minutes while no tool call was running. Continue the task from where you stopped. Do not repeat steps that already succeeded.'

/** The error a turn ends with when restarts did not bring the agent back. */
export const ACP_UNRESPONSIVE_MESSAGE =
  'The agent stopped responding and did not recover after Roo interrupted it. Send a message to try again, or pick another agent.'

/**
 * How long an agent CLI may take to start (spawn, ACP initialize, session
 * new or load) before Roo restarts it. A CLI can hang here for good: an ACP
 * handshake it never answers, a login prompt nobody sees. Generous, because a
 * first launch through npx may download the agent first.
 */
export const ACP_SETUP_STALL_MS = 5 * 60_000

/** Restarts of a CLI that hangs at start-up before the turn gets an error. */
export const ACP_MAX_SETUP_RESTARTS = 2

/** The error a turn ends with when restarting did not get the CLI started. */
export const ACP_SETUP_UNRESPONSIVE_MESSAGE =
  'The agent did not finish starting, even after Roo restarted it. Check that the agent CLI works and is signed in, then send a message to try again.'

const KILL_GRACE_MS = 2_000

/**
 * How much of the earlier chat, in characters, is sent again after the agent
 * failed to answer when it was given all of it. Each further failure in a row
 * allows a quarter of that. The chat, or one message in it, may be what the
 * agent refuses, and would otherwise be refused with every later message too.
 */
const RESENT_CHAT_CHARS = 200_000

/** How long quitting waits for agents to end before killing them. */
const QUIT_GRACE_MS = 1_000

/** Agent processes of every runtime, including ones still starting. */
const liveAgentPids = new Set<number>()

export class AcpAgentSessionBusyError extends RooAgentError {
  constructor() {
    super('An ACP turn is already running for this conversation')
    this.name = 'AcpAgentSessionBusyError'
  }
}

/** What the user reads when an agent cannot be made to ask in Auto or Manual. */
export const ACP_CANNOT_ASK_MESSAGE =
  'Roo could not make this agent ask before it changes something, so it was not started. Send the message again, or switch to Full access to let it act without asking.'

export class AcpAgentPreparationError extends RooAgentError {
  constructor(
    message = 'The agent could not start.',
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = 'AcpAgentPreparationError'
  }
}

/**
 * The conversation asked for a model the agent would not switch to. The turn
 * fails with this message rather than running on the CLI's default model,
 * which the user did not choose and may not be able to pay for.
 */
export class AcpAgentModelError extends RooAgentError {
  constructor(modelId: string, options?: { cause?: unknown }) {
    super(
      `The agent could not switch to the model "${modelId}". Pick another model, or choose Agent default.`,
      options,
    )
    this.name = 'AcpAgentModelError'
  }
}

/**
 * Owns the persistent ACP process for each agent/conversation pair. Saved display
 * messages seed fresh sessions; a pre-prompt resume retry shares the same UI
 * response and turn lock, so neither replies nor browser actions are duplicated.
 */
export class AcpAgentRuntime {
  private readonly serverPort: number
  private readonly resourcesDir: string | null
  private readonly rooDir: string
  private readonly stateDir: string
  private readonly idleTimeoutMs: number
  private readonly maxIdleSessions: number
  private readonly stallTimeoutMs: number
  private readonly cancelGraceMs: number
  private readonly setupStallMs: number
  private readonly createProvider: (
    settings: AcpxProviderSettings,
  ) => AcpxProvider
  private readonly permissions: AgentPermissions
  private readonly sessions = new Map<string, ActiveAcpSession>()
  private readonly activeTurns = new Set<string>()
  /**
   * Running turns whose agent was edited since they started, by session key,
   * with the options to close their session with once the turn ends.
   */
  private readonly closeAfterTurn = new Map<
    string,
    { discardPersistentState?: boolean }
  >()
  /**
   * The latest turn of each scheduled run until `discard` ends its session.
   * `started` settles when its agent runs, or was stopped while starting.
   */
  private readonly scheduled = new Map<string, { started: Promise<void> }>()
  /** Session keys currently being prepared by `warm`, so a turn can await them. */
  private readonly warming = new Map<string, PendingSetup>()
  /**
   * Evicted or stopped sessions whose process is still shutting down. A new
   * message to the same conversation waits for the close before resuming the
   * session, so two runtimes never hold the same acpx record at once.
   */
  private readonly evicting = new Map<string, Promise<void>>()
  /** Turns in a row that gave the agent the chat and got no answer. */
  private readonly unansweredChats = new Map<string, number>()
  /**
   * Conversations whose agent's account reached its limit or is signed out.
   * A CLI may keep its account in memory (Codex does), so the next message
   * starts a new process, which runs on the account the user signed in to
   * meanwhile. Kept here because the session may be closed before that.
   */
  private readonly refusedAccounts = new Set<string>()
  /** Records of the chats that must not be written to `stateDir`. */
  private readonly unsaved: UnsavedSessionStore
  /** Records of all other chats. */
  private readonly saved: AcpSessionStore
  /** By agent id; aborted once that agent is deleted (see deleteAgent). */
  private readonly deletions = new Map<string, AbortController>()
  private readonly backgroundListeners = new Set<
    (reply: AcpBackgroundReply) => void
  >()
  private readonly backgroundBaselines = new Map<string, string>()
  private readonly backgroundPending = new Map<
    string,
    { text: string; current: string }
  >()
  private readonly backgroundTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >()
  private readonly latestSessionRecords = new Map<string, AcpSessionRecord>()
  private readonly sessionInfo = new Map<
    string,
    { agentId: string; conversationId: string }
  >()
  private workspaceReady?: Promise<string>

  // Materialize the single shared ACP workspace (CLAUDE.md / AGENTS.md) once and
  // reuse it for every conversation. A failed attempt is not kept, and a
  // workspace removed while Roo runs is made again: no agent starts without it.
  private async ensureWorkspace(): Promise<void> {
    const ready = this.workspaceReady
    if (ready && !existsSync(await ready) && this.workspaceReady === ready) {
      this.workspaceReady = undefined
    }
    this.workspaceReady ??= ensureAcpWorkspace(this.rooDir).catch((error) => {
      this.workspaceReady = undefined
      throw error
    })
    await this.workspaceReady
  }

  constructor(options: AcpAgentRuntimeOptions) {
    guardOutput()
    this.serverPort = options.serverPort
    this.resourcesDir = options.resourcesDir ?? null
    this.rooDir = options.rooDir ?? getDataDir()
    this.stateDir =
      options.stateDir ?? join(this.rooDir, 'agents', 'acp-sessions')
    this.saved = new ObservedAcpSessionStore(
      createFileSessionStore({ stateDir: this.stateDir }),
      (record) => this.observeSessionRecord(record),
    )
    this.unsaved = new UnsavedSessionStore((record) =>
      this.observeSessionRecord(record),
    )
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
    this.maxIdleSessions = options.maxIdleSessions ?? MAX_IDLE_ACP_SESSIONS
    this.stallTimeoutMs = options.stallTimeoutMs ?? ACP_STALL_TIMEOUT_MS
    this.cancelGraceMs = options.cancelGraceMs ?? ACP_CANCEL_GRACE_MS
    this.setupStallMs = options.setupStallMs ?? ACP_SETUP_STALL_MS
    const createProvider = options.createProvider ?? createAcpxProvider
    this.createProvider = (settings) =>
      markAgentErrors(createProvider(settings))
    this.permissions = options.permissions ?? new AgentPermissions()
  }

  async stream(
    request: AcpAgentStreamInput,
  ): Promise<ReadableStream<UIMessageChunk>> {
    const deleted = this.deletion(request.agent.id).signal
    const input: AcpAgentStreamInput = {
      ...request,
      // Deleting the agent stops the turn the way the user's Stop does.
      abortSignal: request.abortSignal
        ? AbortSignal.any([request.abortSignal, deleted])
        : deleted,
    }
    const sessionKey = deriveAcpSessionKey(input.agent.id, input.conversationId)
    if (this.activeTurns.has(sessionKey)) {
      throw new AcpAgentSessionBusyError()
    }
    this.flushBackgroundReply(sessionKey)
    this.sessionInfo.set(sessionKey, {
      agentId: input.agent.id,
      conversationId: input.conversationId,
    })
    this.activeTurns.add(sessionKey)
    let tell: ((message: string) => void) | undefined
    const endPermissions = this.permissions.begin(sessionKey, {
      runId: crypto.randomUUID(),
      accessMode: () => input.accessMode ?? 'full',
      ...input.permissions,
      conversationId: input.conversationId,
      signal: input.abortSignal,
      tell: (message) => tell?.(message),
    })

    const startContext = startFailureContext(input.agent)
    let createdSession = false
    let streamStarted = false

    try {
      // A pre-warm may be starting this exact session. Wait for it instead of
      // preparing a second process for the same conversation, but not past
      // Stop: a CLI can hang at start-up (a login prompt, an ACP handshake it
      // never answers). A stopped wait abandons the warm-up, so the next
      // message starts its own process instead of waiting on it again.
      const pendingWarm = this.warming.get(sessionKey)
      if (pendingWarm) {
        await untilAborted(pendingWarm.done, input.abortSignal).catch(
          (error: unknown) => {
            if (!input.abortSignal?.aborted) return
            this.abandonSetup(sessionKey, pendingWarm)
            throw error
          },
        )
      }
      const setup = newSetup()
      // Stop ends the turn now even when the CLI never finishes starting (also
      // when it is restarted during the turn); a setup that completes later is
      // closed rather than kept (see acquireSession).
      input.abortSignal?.addEventListener('abort', () => abandon(setup), {
        once: true,
      })

      let session: ActiveAcpSession
      let recovered = false
      let replaced = false
      const prepare = async () => {
        input.abortSignal?.throwIfAborted()
        const begun = await this.beginSession(input, setup)
        session = begun.session
        createdSession ||= begun.created
        input.abortSignal?.throwIfAborted()
      }
      const startOver = () =>
        this.resetSession(sessionKey, this.storeFor(input))
      const canRecover = (error: unknown) =>
        !input.abortSignal?.aborted &&
        (isResumeFailure(error)
          ? !recovered
          : !replaced && isLostSession(error))
      const recover = async (error: unknown) => {
        if (!canRecover(error)) throw error
        if (!isResumeFailure(error)) {
          replaced = true
          await this.replaceLostSession(input, () => prepare().catch(recover))
          return
        }
        recovered = true
        logger.warn('Starting a fresh ACP session after resume failed', {
          agentId: input.agent.id,
          conversationId: input.conversationId,
        })
        await startOver()
        await prepare()
        session.hasHistory = false
      }
      setup.done = (async () => {
        try {
          await prepare()
        } catch (error) {
          await recover(error)
        }
      })()
      if (input.scheduled) {
        this.scheduled.set(sessionKey, { started: setup.done.catch(() => {}) })
      }
      await untilAborted(setup.done, input.abortSignal)
      input.onAgentReady?.()

      // One UI response spans a possible pre-prompt resume retry. The failed
      // attempt must not create an empty assistant reply or persist its error.
      const responseId = crypto.randomUUID()
      let failed = false
      let shown: { text: string; error: unknown } | undefined
      const stream = createUIMessageStream<UIMessage>({
        originalMessages: input.messages,
        generateId: () => responseId,
        execute: async ({ writer }) => {
          writer.write({ type: 'start', messageId: responseId })
          tell = (message) => writeText(writer, message)
          failed = await this.runAttempts(
            {
              input,
              sessionKey,
              chat: this.chatFor(sessionKey, input.messages),
              session: () => session,
              prepare,
              startOver,
              recover,
              canRecover,
              onShown: (text, error) => {
                shown = { text, error }
              },
            },
            writer,
          )
        },
        onFinish: async ({ messages, isAborted }) => {
          if (!failed && !isAborted) {
            session.hasHistory = true
            session.promptInstructions = undefined
          }
          await input.onFinish?.({ messages, isAborted })
        },
        onError: (error) => {
          failed = true
          // An error chunk arrives here as its text. That can be a reason only
          // the agent gave, so the log gets the error it was made from.
          const cause =
            shown && error instanceof Error && error.message === shown.text
              ? shown.error
              : error
          logger.error('ACP agent stream failed', {
            agentId: input.agent.id,
            conversationId: input.conversationId,
            ...agentErrorLog(cause, startContext),
          })
          return acpUiErrorMessage(error, startContext)
        },
      })
      streamStarted = true
      return releaseOnEnd(stream, () => {
        endPermissions()
        this.endTurn(sessionKey)
        this.captureBackgroundBaseline(sessionKey)
        const active = this.sessions.get(sessionKey)
        if (active) this.scheduleIdleClose(sessionKey, active)
        this.evictIdleSessions()
      })
    } catch (error) {
      if (input.abortSignal?.aborted) {
        // Stopped while the agent was starting: not a failure to report.
        throw error
      }
      if (createdSession) {
        await this.close(input.agent.id, input.conversationId).catch(() => {})
      }
      logger.error('ACP agent preparation failed', {
        agentId: input.agent.id,
        conversationId: input.conversationId,
        ...agentErrorLog(error, startContext, true),
      })
      throw new AcpAgentPreparationError(
        isRuntimeError(error)
          ? error.message
          : describeStartFailure(error, startContext),
      )
    } finally {
      if (!streamStarted) {
        endPermissions()
        this.endTurn(sessionKey)
      }
    }
  }

  private chatFor(sessionKey: string, messages: UIMessage[]): UIMessage[] {
    const failures = this.unansweredChats.get(sessionKey)
    return failures
      ? shortenHistory(messages, RESENT_CHAT_CHARS / 4 ** (failures - 1))
      : messages
  }

  /**
   * Runs the turn's prompt. True when the turn failed.
   *
   * An agent that failed without any output on the prompt that gave it the
   * chat may have refused that prompt, and then does not have the chat. The
   * next message goes to a new session and carries the chat again.
   */
  private async runAttempts(
    turn: AcpTurnContext,
    writer: UIMessageStreamWriter<UIMessage>,
  ): Promise<boolean> {
    const { input, sessionKey } = turn
    const progress = { gaveChat: false, answered: false }
    const failed = await this.attemptUntilDone(turn, writer, progress)
    if (progress.answered || (!failed && !input.abortSignal?.aborted)) {
      this.unansweredChats.delete(sessionKey)
    } else if (failed && progress.gaveChat) {
      const failures = this.unansweredChats.get(sessionKey) ?? 0
      this.unansweredChats.set(sessionKey, failures + 1)
      // Closing may wait on an agent that hangs.
      await boundedBy(turn.startOver(), this.cancelGraceMs)
    }
    return failed
  }

  /**
   * Prompts the agent, retrying a pre-output resume failure and resuming an
   * agent that stalled (see ACP_STALL_TIMEOUT_MS). True when the turn failed.
   */
  private async attemptUntilDone(
    turn: AcpTurnContext,
    writer: UIMessageStreamWriter<UIMessage>,
    progress: { gaveChat: boolean; answered: boolean },
  ): Promise<boolean> {
    const { input } = turn
    // Set after a stalled step: the next attempt resumes the agent.
    let resume: UIMessage[] | undefined
    let stalls = 0
    while (true) {
      input.abortSignal?.throwIfAborted()
      if (!turn.session().hasHistory) progress.gaveChat = true
      const { attempt, turnError } = await this.runAttempt(turn, writer, resume)
      if (attempt.produced) {
        progress.answered = true
        turn.session().hasHistory = true
      }
      if (attempt.outcome === 'retry') {
        await turn.recover(turnError)
        continue
      }
      if (attempt.outcome !== 'stalled') return attempt.outcome === 'failed'
      stalls = attempt.produced ? 1 : stalls + 1
      if (stalls > ACP_MAX_STALL_RECOVERIES) {
        logger.error('ACP agent stopped responding', {
          agentId: input.agent.id,
          conversationId: input.conversationId,
          stalls,
        })
        writer.write({ type: 'error', errorText: ACP_UNRESPONSIVE_MESSAGE })
        return true
      }
      logger.warn('ACP agent stalled; resuming it', {
        agentId: input.agent.id,
        conversationId: input.conversationId,
        restarted: attempt.restarted,
        stalls,
      })
      if (this.sessions.get(turn.sessionKey) !== turn.session()) {
        // Restarted: a fresh process resumes the saved session record.
        await turn.prepare().catch(turn.recover)
      }
      resume = [
        ...(turn.session().hasHistory ? [] : turn.chat),
        {
          id: crypto.randomUUID(),
          role: 'user',
          parts: [{ type: 'text', text: ACP_STALL_CONTINUE_MESSAGE }],
        },
      ]
    }
  }

  private async runAttempt(
    turn: AcpTurnContext,
    writer: UIMessageStreamWriter<UIMessage>,
    resume: UIMessage[] | undefined,
  ): Promise<{ attempt: AttemptResult; turnError: unknown }> {
    const { input, sessionKey } = turn
    const session = turn.session()
    const messages =
      resume ??
      (session.hasHistory ? latestUserTurn(input.messages) : turn.chat)
    const modelMessages = await convertHistory(
      withInstructions(
        await this.withReadableImages(
          sessionKey,
          session.store,
          messages,
          input.abortSignal,
        ),
        session.promptInstructions,
      ),
    )
    let turnError: unknown
    // Aborted by the stall watchdog only; Stop arrives on the turn's signal.
    const nudge = new AbortController()
    const result = streamText({
      model: session.provider.languageModel(),
      messages: modelMessages,
      abortSignal: input.abortSignal
        ? AbortSignal.any([input.abortSignal, nudge.signal])
        : nudge.signal,
      stopWhen: stepCountIs(1),
      onError: ({ error }) => {
        markAgentError(error)
        turnError = error
      },
    })
    const supervisor = new AttemptSupervisor({
      write: (chunk) => writer.write(chunk),
      canRecover: () => turn.canRecover(turnError),
      stopSignal: input.abortSignal,
      waitsForUser: () => this.permissions.isWaiting(sessionKey),
      stallTimeoutMs: this.stallTimeoutMs,
      graceMs: this.cancelGraceMs,
      nudge: () => nudge.abort(new Error('ACP agent stalled')),
      onCancelling: (settled) => {
        session.unwinding ??= settled
      },
      restart: () => this.restartStuckSession(sessionKey, session),
    })
    try {
      const attempt = await supervisor.run(
        result.toUIMessageStream({
          sendStart: false,
          onError: (error) => {
            markAgentError(error)
            turnError = error
            const text = acpUiErrorMessage(
              error,
              startFailureContext(input.agent),
            )
            turn.onShown(text, error)
            return text
          },
        }),
      )
      if (attempt.outcome === 'failed' && isAccountFailure(turnError)) {
        this.refusedAccounts.add(sessionKey)
      }
      return { attempt, turnError }
    } finally {
      session.unwinding = undefined
    }
  }

  /**
   * The messages with their pictures as recognized text, for an agent that
   * takes no pictures: acpx refuses its whole prompt over a single one.
   */
  private async withReadableImages(
    sessionKey: string,
    store: AcpSessionStore,
    messages: UIMessage[],
    signal: AbortSignal | undefined,
  ): Promise<UIMessage[]> {
    if (!messages.some((message) => partsOf(message).some(isImagePart))) {
      return messages
    }
    const record = await store.load(sessionKey)
    if (!record || record.agentCapabilities?.promptCapabilities?.image) {
      return messages
    }
    try {
      const readable: UIMessage[] = []
      for (const message of messages) {
        readable.push(await withImagesAsText(message, signal))
      }
      return readable
    } catch (error) {
      // Stopped while reading them: the prompt is not sent any more.
      if (signal?.aborted) return messages
      throw error
    }
  }

  // There is deliberately no `steer()`. acpx's "steer" prompt mode does not
  // inject into the running turn: it queues a full extra turn behind it, with
  // no abort signal and outside `activeTurns`, so it would run twice (once
  // hidden, still running after Stop). A message typed mid-turn stays queued
  // on the conversation run and is sent as the run's next turn instead.

  /**
   * Starts the agent process for a conversation before its first turn.
   *
   * A new conversation otherwise pays the CLI cold start (spawn, ACP handshake,
   * MCP tool discovery) inside the first message. Preparing the same policy the
   * first turn will ask for lets that work overlap with the user typing; the
   * turn then finds a matching fingerprint and reuses the process. Best-effort:
   * the caller ignores a failure and the turn prepares again from scratch.
   */
  async warm(input: AcpAgentWarmInput): Promise<void> {
    const sessionKey = deriveAcpSessionKey(input.agent.id, input.conversationId)
    if (this.activeTurns.has(sessionKey) || this.warming.has(sessionKey)) return
    // Only a message can tell that the user has signed in again.
    if (this.refusedAccounts.has(sessionKey)) return
    this.sessionInfo.set(sessionKey, {
      agentId: input.agent.id,
      conversationId: input.conversationId,
    })

    let createdSession = false
    const setup = newSetup()
    const pending = (async () => {
      try {
        const begun = await this.beginSession(input, setup)
        createdSession = begun.created
        this.scheduleIdleClose(sessionKey, begun.session)
      } catch (error) {
        if (createdSession) {
          await this.close(input.agent.id, input.conversationId).catch(() => {})
        }
        throw error
      }
    })()
    setup.done = pending.catch(() => {})
    this.warming.set(sessionKey, setup)
    try {
      await pending
    } finally {
      if (this.warming.get(sessionKey) === setup)
        this.warming.delete(sessionKey)
      this.evictIdleSessions()
    }
  }

  /** Stops waiting for a setup; whatever it starts later is closed. */
  private abandonSetup(sessionKey: string, setup: PendingSetup): void {
    abandon(setup)
    if (this.warming.get(sessionKey) === setup) this.warming.delete(sessionKey)
  }

  /**
   * Builds the session policy, acquires (or creates) the process and applies the
   * per-turn provider settings. Shared by a warmed session and a real turn so
   * both produce the same policy fingerprint.
   */
  private async beginSession(
    input: AcpAgentWarmInput,
    setup?: PendingSetup,
  ): Promise<{
    session: ActiveAcpSession
    created: boolean
  }> {
    await this.ensureWorkspace()
    const policy = await buildAcpAgentPolicy({
      agent: input.agent,
      conversationId: input.conversationId,
      serverPort: this.serverPort,
      browserToolLeaseToken: input.browserToolLeaseToken,
      readOnly: input.readOnly,
      accessMode: input.accessMode,
      browserContext: input.browserContext,
      resourcesDir: this.resourcesDir,
      rooDir: this.rooDir,
    })
    const deleted = this.deletion(input.agent.id).signal
    for (let restarts = 0; ; restarts++) {
      const acquired = await this.acquireSession(
        policy,
        input.agent,
        this.storeFor(input),
        deleted,
        setup,
      )
      const outcome = await this.superviseSettings(
        policy.sessionKey,
        acquired,
        applySettings(
          acquired.session.provider,
          policy,
          input.agent,
          acquired.session,
        ),
        setup,
      )
      if (outcome.kind === 'ready') return acquired
      if (outcome.kind === 'failed') throw outcome.error
      if (outcome.kind === 'stopped') {
        throw new DOMException('ACP setup was stopped', 'AbortError')
      }
      if (restarts >= ACP_MAX_SETUP_RESTARTS) {
        throw new AcpAgentPreparationError(ACP_SETUP_UNRESPONSIVE_MESSAGE)
      }
    }
  }

  /**
   * Keeps an agent that hangs on a turn's settings from holding the chat.
   *
   * For a saved session, `startProvider` returns before there is a process:
   * acpx starts the CLI for the first setting, so one that hangs at start-up
   * hangs here. The same limits apply as in `startProvider`. Only an agent
   * that was already running gets a moment to answer after Stop.
   */
  private async superviseSettings(
    sessionKey: string,
    { session, created }: { session: ActiveAcpSession; created: boolean },
    settings: Promise<void>,
    setup?: PendingSetup,
  ): Promise<SetupOutcome> {
    const supervise = async () => {
      const outcome = await settleWithin(
        settings,
        this.setupStallMs,
        setup?.stop.signal,
      )
      if (outcome.kind === 'ready' || outcome.kind === 'failed') return outcome
      const answered =
        outcome.kind === 'stopped' &&
        !created &&
        (await settleWithin(settings, this.cancelGraceMs)).kind !== 'stalled'
      if (!answered) await this.restartStuckSession(sessionKey, session)
      return outcome
    }
    const supervised = supervise()
    session.unwinding = supervised.then(() => {})
    try {
      return await supervised
    } finally {
      session.unwinding = undefined
    }
  }

  private storeFor(input: AcpAgentWarmInput): AcpSessionStore {
    return input.persist === false ? this.unsaved : this.saved
  }

  /**
   * Called with what an ACP agent said after its turn had already ended, such
   * as the answer to a background task. Returns an unsubscribe function.
   */
  subscribeBackgroundReplies(
    listener: (reply: AcpBackgroundReply) => void,
  ): () => void {
    this.backgroundListeners.add(listener)
    return () => {
      this.backgroundListeners.delete(listener)
    }
  }

  private observeSessionRecord(record: AcpSessionRecord): void {
    const sessionKey =
      typeof record.name === 'string' && record.name ? record.name : undefined
    if (!sessionKey) return
    this.latestSessionRecords.set(sessionKey, record)
    if (this.activeTurns.has(sessionKey)) return
    const baseline = this.backgroundBaselines.get(sessionKey)
    if (baseline === undefined) return
    const current = agentConversationText(record)
    if (!current.startsWith(baseline)) {
      this.backgroundBaselines.set(sessionKey, current)
      return
    }
    const added = current.slice(baseline.length)
    if (!added) return
    this.backgroundPending.set(sessionKey, { text: added, current })
    const existing = this.backgroundTimers.get(sessionKey)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(
      () => this.flushBackgroundReply(sessionKey),
      BACKGROUND_REPLY_DEBOUNCE_MS,
    )
    timer.unref?.()
    this.backgroundTimers.set(sessionKey, timer)
  }

  private captureBackgroundBaseline(sessionKey: string): void {
    const record = this.latestSessionRecords.get(sessionKey)
    if (record) {
      this.backgroundBaselines.set(sessionKey, agentConversationText(record))
    } else {
      this.backgroundBaselines.delete(sessionKey)
    }
    this.backgroundPending.delete(sessionKey)
    const timer = this.backgroundTimers.get(sessionKey)
    if (timer) clearTimeout(timer)
    this.backgroundTimers.delete(sessionKey)
  }

  private flushBackgroundReply(sessionKey: string): void {
    const timer = this.backgroundTimers.get(sessionKey)
    if (timer) clearTimeout(timer)
    this.backgroundTimers.delete(sessionKey)
    const pending = this.backgroundPending.get(sessionKey)
    if (!pending) return
    this.backgroundPending.delete(sessionKey)
    this.backgroundBaselines.set(sessionKey, pending.current)
    const text = pending.text.trim()
    if (!text) return
    const info = this.sessionInfo.get(sessionKey)
    if (!info) return
    for (const listener of [...this.backgroundListeners]) {
      try {
        listener({ ...info, text })
      } catch (error) {
        logger.warn('Background ACP reply listener failed', {
          agentId: info.agentId,
          conversationId: info.conversationId,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  private forgetBackgroundReplies(sessionKey: string): void {
    this.captureBackgroundBaseline(sessionKey)
    this.backgroundBaselines.delete(sessionKey)
    this.latestSessionRecords.delete(sessionKey)
    this.sessionInfo.delete(sessionKey)
  }

  async close(
    agentId: string,
    conversationId: string,
    options: { discardPersistentState?: boolean } = {},
  ): Promise<boolean> {
    const sessionKey = deriveAcpSessionKey(agentId, conversationId)
    if (options.discardPersistentState) this.permissions.forget(sessionKey)
    try {
      const warming = this.warming.get(sessionKey)
      if (warming) {
        this.abandonSetup(sessionKey, warming)
        await boundedBy(warming.done, this.cancelGraceMs)
      }
      const session = this.sessions.get(sessionKey)
      if (!session) return warming !== undefined
      this.sessions.delete(sessionKey)
      clearIdleTimer(session)
      await session.provider.close('close', options)
      return true
    } finally {
      if (options.discardPersistentState) {
        this.unsaved.delete(sessionKey)
        this.forgetBackgroundReplies(sessionKey)
      }
    }
  }

  /**
   * Ends what the agent still runs once the user pressed Stop.
   *
   * Cancelling the prompt is not enough: Claude Code keeps its background
   * commands and subagents, and starts working again by itself when one of
   * them ends. The process goes with everything it started, after the
   * cancelled turn has unwound. acpx's record stays, so the next message
   * resumes the session. "Steer now" does not come here: that run goes on.
   */
  endAfterStop(agentId: string, conversationId: string): void {
    const sessionKey = deriveAcpSessionKey(agentId, conversationId)
    const session = this.sessions.get(sessionKey)
    if (!session) return
    // Dropped now, so a message sent right away waits below for the end of
    // this process instead of using it.
    this.sessions.delete(sessionKey)
    clearIdleTimer(session)
    const ending: Promise<void> = Promise.resolve(session.unwinding)
      .then(() => {
        const newer = this.evicting.get(sessionKey)
        // The agent ignored the cancel: restartStuckSession already ends it.
        if (newer !== ending) return newer
        return this.stopProvider(session.provider, session.pids, 'stopped')
      })
      .finally(() => {
        if (this.evicting.get(sessionKey) === ending) {
          this.evicting.delete(sessionKey)
        }
      })
    this.evicting.set(sessionKey, ending)
  }

  /**
   * Ends the session of a scheduled run, which is never continued, and forgets
   * its record. The agent is not asked to close the session: many CLIs cannot,
   * and acpx would start one that has already gone just to ask it.
   */
  async discard(agentId: string, conversationId: string): Promise<void> {
    const sessionKey = deriveAcpSessionKey(agentId, conversationId)
    const turn = this.scheduled.get(sessionKey)
    if (!turn) return
    // A newer turn of the run uses the session now, and has it ended later.
    const isTakenOver = () => this.scheduled.get(sessionKey) !== turn
    await turn.started
    if (isTakenOver()) return
    this.permissions.forget(sessionKey)
    this.endAfterStop(agentId, conversationId)
    await this.evicting.get(sessionKey)
    if (isTakenOver()) return
    this.scheduled.delete(sessionKey)
    this.unsaved.delete(sessionKey)
    this.unansweredChats.delete(sessionKey)
    this.refusedAccounts.delete(sessionKey)
  }

  /**
   * Closes the agent's sessions. With `letTurnsFinish`, one that is running a
   * turn is closed when that turn ends, so its reply is not cut off.
   */
  async closeAllForAgent(
    agentId: string,
    {
      letTurnsFinish = false,
      ...options
    }: { discardPersistentState?: boolean; letTurnsFinish?: boolean } = {},
  ): Promise<number> {
    const prefix = `acp:${agentId}:`
    const running = new Set<string>()
    if (letTurnsFinish) {
      // Not from `sessions`: a turn whose agent is still starting has none.
      for (const sessionKey of this.activeTurns) {
        if (!sessionKey.startsWith(prefix)) continue
        running.add(sessionKey)
        this.closeAfterTurn.set(sessionKey, options)
      }
    }
    const sessionKeys = [...this.sessions.keys()].filter(
      (key) => key.startsWith(prefix) && !running.has(key),
    )
    await Promise.all(
      sessionKeys.map(async (sessionKey) => {
        const session = this.sessions.get(sessionKey)
        if (!session) return
        this.sessions.delete(sessionKey)
        clearIdleTimer(session)
        await session.provider.close('agent-delete', options)
      }),
    )
    return sessionKeys.length
  }

  /**
   * Ends every agent session of a deleted conversation and removes what acpx
   * saved of them.
   *
   * acpx keeps all messages of a session in one file and never deletes it, not
   * even when the session is discarded. The files are found by name, because
   * most belong to agents that are not running (evicted, or not used since
   * Roo started) or that the conversation used before its current one.
   */
  async deleteConversation(conversationId: string): Promise<void> {
    const suffix = `:${conversationId}`
    const stopSessions = () =>
      Promise.all(
        [...this.sessions]
          .filter(([sessionKey]) => sessionKey.endsWith(suffix))
          .map(async ([sessionKey, session]) => {
            this.sessions.delete(sessionKey)
            clearIdleTimer(session)
            await this.stopProvider(
              session.provider,
              session.pids,
              'conversation-delete',
            )
          }),
      )
    const warming = [...this.warming].filter(([key]) => key.endsWith(suffix))
    for (const [sessionKey, setup] of warming) {
      this.abandonSetup(sessionKey, setup)
    }
    // A session that is still starting or closing would write its file again.
    await stopSessions()
    await Promise.all(warming.map(([, setup]) => setup.done))
    await stopSessions()
    await Promise.all(
      [...this.evicting]
        .filter(([sessionKey]) => sessionKey.endsWith(suffix))
        .map(([, closing]) => closing),
    )
    const directory = join(this.stateDir, 'sessions')
    const fileSuffix = `${encodeURIComponent(suffix)}.json`
    const names = await readdir(directory).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    })
    await Promise.all(
      names
        .filter((name) => name.endsWith(fileSuffix))
        .map((name) => rm(join(directory, name), { force: true })),
    )
  }

  /**
   * Ends all work of a deleted agent and never starts it again.
   *
   * Its turns end as stopped, so what they said is kept. Its processes are
   * killed rather than asked: an agent may ignore a cancel. The saved session
   * is not discarded through acpx, which would start the agent once more just
   * to tell it so.
   */
  async deleteAgent(agentId: string): Promise<void> {
    this.deletion(agentId).abort(
      new DOMException('The agent was deleted', 'AbortError'),
    )
    const prefix = deriveAcpSessionKey(agentId, '')
    for (const [sessionKey, setup] of this.warming) {
      if (sessionKey.startsWith(prefix)) this.abandonSetup(sessionKey, setup)
    }
    const sessions = [...this.sessions].filter(([key]) =>
      key.startsWith(prefix),
    )
    await Promise.all(
      sessions.map(async ([sessionKey, session]) => {
        this.sessions.delete(sessionKey)
        clearIdleTimer(session)
        await this.stopProvider(session.provider, session.pids, 'agent-delete')
      }),
    )
  }

  private deletion(agentId: string): AbortController {
    let deletion = this.deletions.get(agentId)
    if (!deletion) {
      deletion = new AbortController()
      this.deletions.set(agentId, deletion)
    }
    return deletion
  }

  private async acquireSession(
    policy: AcpAgentPolicy,
    agent: AcpAgentDefinition,
    store: AcpSessionStore,
    deleted: AbortSignal,
    setup?: PendingSetup,
  ): Promise<{ session: ActiveAcpSession; created: boolean }> {
    const fingerprint = policyFingerprint(policy)
    // A Stop that the agent has not acknowledged yet: wait until the turn
    // unwinds (or its process is restarted) before deciding to reuse it.
    await this.sessions.get(policy.sessionKey)?.unwinding
    const existing = this.sessions.get(policy.sessionKey)
    const refused = this.refusedAccounts.delete(policy.sessionKey)
    // ACP has no generic reset value for a config option. Closing a session
    // that had an effort applied lets the new session start at the agent's
    // own default, with the saved chat.
    const effortDropped =
      Boolean(existing?.appliedEffort) && !agent.reasoningEffort
    if (
      existing &&
      !refused &&
      !effortDropped &&
      existing.policyFingerprint === fingerprint &&
      existing.store === store
    ) {
      clearIdleTimer(existing)
      // Map order is the LRU order for eviction: re-inserting marks this
      // session as the most recently used.
      this.sessions.delete(policy.sessionKey)
      this.sessions.set(policy.sessionKey, existing)
      return { session: existing, created: false }
    }

    if (existing) {
      this.sessions.delete(policy.sessionKey)
      clearIdleTimer(existing)
      await existing.provider.close(refused ? 'account' : 'policy-change')
    }
    // An evicted process still saves its session while it closes.
    await this.evicting.get(policy.sessionKey)
    if (!policy.fullAccess || policy.fullAccessModeCandidates.length === 0) {
      await this.leaveUnattendedMode(policy, store)
    }
    await this.leaveDroppedChoices(policy.sessionKey, agent, store)
    const { provider, pids, givenUp, hasHistory } = await this.startProvider(
      policy,
      store,
      deleted,
      setup,
    )
    if (deleted.aborted) {
      await this.stopProvider(provider, pids, 'agent-delete')
      deleted.throwIfAborted()
    }

    const session: ActiveAcpSession = {
      provider,
      pids,
      givenUp,
      promptInstructions: policy.promptInstructions,
      policyFingerprint: fingerprint,
      store,
      hasHistory,
      idleTimer: null,
    }
    this.sessions.set(policy.sessionKey, session)
    this.evictIdleSessions()
    return { session, created: true }
  }

  /**
   * Ends the unattended mode an earlier Full access turn set (applyFullAccess).
   *
   * A CLI may resume a session in the mode of its last prompt, as Claude Code
   * does, so not asking for the unattended mode is not enough. acpx sets the
   * mode saved here on the process that runs the next prompt. Where Roo does
   * not know the CLI's asking mode, a new session starts in its own, with the
   * saved chat.
   */
  private async leaveUnattendedMode(
    policy: AcpAgentPolicy,
    store: AcpSessionStore,
  ): Promise<void> {
    const record = await store.load(policy.sessionKey)
    if (!record || !isUnattended(record, policy)) return
    await store.save({
      ...record,
      acpx: {
        ...record.acpx,
        desired_mode_id: policy.askingMode,
        ...(policy.askingMode ? {} : { reset_on_next_ensure: true }),
      },
    })
  }

  /**
   * Starts a new session when the saved one runs on a model or effort that is
   * no longer chosen ("Agent default" picked again, effort removed).
   *
   * acpx sets both again when it resumes the session, and the CLI itself goes
   * on with the model the session last used, so resuming cannot get back to
   * the agent's own default. The new session gets the saved chat.
   */
  private async leaveDroppedChoices(
    sessionKey: string,
    agent: AcpAgentDefinition,
    store: AcpSessionStore,
  ): Promise<void> {
    const record = await store.load(sessionKey)
    const saved = record?.acpx
    if (!record || !saved) return
    const modelDropped = !agent.modelId?.trim() && saved.session_options?.model
    // Only applyReasoningEffort sets these options.
    const effortDropped = !agent.reasoningEffort && saved.desired_config_options
    if (!modelDropped && !effortDropped) return
    await store.save({
      ...record,
      acpx: { ...saved, reset_on_next_ensure: true },
    })
  }

  /**
   * Starts the agent CLI and its ACP session, restarting a CLI that hangs.
   *
   * acpx has no deadline on the ACP handshake or on session new/load, and a
   * CLI stuck there never ends the setup. The pids acpx reports at spawn,
   * before any session record exists, let Roo stop that process: on Stop
   * (the setup is abandoned) at once, and after ACP_SETUP_STALL_MS by
   * restarting it, up to ACP_MAX_SETUP_RESTARTS times.
   */
  private async startProvider(
    policy: AcpAgentPolicy,
    store: AcpSessionStore,
    deleted: AbortSignal,
    setup?: PendingSetup,
  ): Promise<{
    provider: AcpxProvider
    pids: Set<number>
    givenUp: AbortController
    hasHistory: boolean
  }> {
    await this.refreshSavedInstructions(policy, store)
    const { openCodeAsking } = policy
    for (let restarts = 0; ; restarts++) {
      deleted.throwIfAborted()
      const pids = new Set<number>()
      const givenUp = new AbortController()
      if (openCodeAsking) await forgetOpenCodeStarts(openCodeAsking)
      const provider: AcpxProvider = this.createProvider({
        agent: policy.adapter,
        cwd: policy.cwd,
        sessionKey: policy.sessionKey,
        sessionMode: 'persistent',
        stateDir: this.stateDir,
        sessionStore: store,
        agentRegistryOverrides: policy.agentRegistryOverrides,
        agentProcessEnv: policy.agentProcessEnv,
        permissionMode: policy.fullAccess ? 'approve-all' : 'deny-all',
        nonInteractivePermissions: 'deny',
        onPermissionRequest: (request, { signal }) =>
          this.permissions.decide(policy.sessionKey, request, {
            signal,
            reported: (toolCallId) => provider.getToolCall(toolCallId),
            startedInFullAccess: policy.fullAccess,
          }),
        // Roo would write the file or run the command without a request.
        ...(policy.fullAccess ? {} : { fs: false, terminal: false }),
        mcpServers: policy.mcpServers,
        sessionOptions: policy.sessionOptions,
        ...(policy.claudeSettings
          ? { claudeSettings: { ...policy.claudeSettings } }
          : {}),
        ...(openCodeAsking
          ? { onAgentStart: () => startAsking(policy, openCodeAsking) }
          : {}),
        processLifecycle: trackPids(pids, givenUp.signal, deleted),
      })
      const preparing = provider.prepare()
      const outcome = await settleWithin(
        preparing,
        this.setupStallMs,
        setup?.stop.signal,
      )
      if (outcome.kind === 'failed') {
        await this.stopProvider(provider, pids, 'prepare-failed')
        const { model } = policy.sessionOptions
        throw model && isModelRefusal(outcome.error)
          ? refusedModel(model, outcome.error)
          : outcome.error
      }
      if (outcome.kind === 'stopped' || setup?.abandoned) {
        // The turn that asked for it was stopped while the CLI started, and a
        // newer message may already be starting its own process.
        givenUp.abort(new Error('Roo stopped starting this ACP agent'))
        await this.stopProvider(provider, pids, 'abandoned')
        throw new DOMException('ACP setup was stopped', 'AbortError')
      }
      if (outcome.kind === 'stalled') {
        logger.warn('Restarting an ACP agent that did not finish starting', {
          sessionKey: policy.sessionKey,
          restarts,
          pids: pids.size,
        })
        await this.stopProvider(provider, pids, 'setup-unresponsive')
        if (restarts >= ACP_MAX_SETUP_RESTARTS) {
          throw new AcpAgentPreparationError(ACP_SETUP_UNRESPONSIVE_MESSAGE)
        }
        continue
      }
      try {
        const persistedRecord = await store.load(policy.sessionKey)
        // An agent may emit startup notices during prepare(). Only user turns
        // prove it has conversation context; otherwise seed it from SQLite.
        const hasHistory =
          persistedRecord?.messages.some(isAcpUserMessage) ?? false
        return { provider, pids, givenUp, hasHistory }
      } catch (error) {
        await this.stopProvider(provider, pids, 'prepare-failed')
        throw error
      }
    }
  }

  /**
   * Gives a saved session this policy's instructions before it is resumed.
   *
   * acpx resumes a session with the options stored when it was created and
   * ignores the new ones, so an agent resumed after the access mode changed
   * was told the old mode's rules (Full access in a Manual turn).
   */
  private async refreshSavedInstructions(
    policy: AcpAgentPolicy,
    store: AcpSessionStore,
  ): Promise<void> {
    const record = await store.load(policy.sessionKey)
    const saved = record?.acpx?.session_options
    const systemPrompt = policy.sessionOptions.systemPrompt
    if (!record || isDeepStrictEqual(saved?.system_prompt, systemPrompt)) return
    await store.save({
      ...record,
      acpx: {
        ...record.acpx,
        session_options: { ...saved, system_prompt: systemPrompt },
      },
    })
  }

  /**
   * Closes a provider whose CLI may be hung: its processes are killed first,
   * since acpx's close waits on a process that never answers.
   */
  private async stopProvider(
    provider: AcpxProvider,
    pids: Set<number>,
    reason: string,
  ): Promise<void> {
    for (const pid of pids) killTrackedChild(pid)
    await boundedBy(
      provider.close(reason).catch(() => {}),
      this.cancelGraceMs,
    )
  }

  /**
   * Closes the least recently used idle sessions beyond `maxIdleSessions`.
   *
   * Only sessions with no turn in flight and no warm-up in progress count as
   * idle; a busy session is skipped, never closed, so eviction cannot cut off
   * a running turn or a process a turn is about to use. A scheduled run's
   * session is skipped too, because `discard` ends it. Closing releases the
   * process but keeps acpx's persistent record, so `acquireSession` resumes it
   * on the conversation's next message.
   */
  private evictIdleSessions(): void {
    const idle = [...this.sessions.keys()].filter(
      (key) =>
        !this.activeTurns.has(key) &&
        !this.warming.has(key) &&
        !this.scheduled.has(key),
    )
    const excess = idle.length - this.maxIdleSessions
    for (const sessionKey of idle.slice(0, Math.max(0, excess))) {
      this.closeInBackground(sessionKey, 'evicted')
    }
  }

  /** Frees the conversation for its next turn. */
  private endTurn(sessionKey: string): void {
    this.activeTurns.delete(sessionKey)
    const options = this.closeAfterTurn.get(sessionKey)
    if (!options) return
    this.closeAfterTurn.delete(sessionKey)
    this.closeInBackground(sessionKey, 'agent-update', options)
  }

  /** Closes a session; the conversation's next message waits for the end. */
  private closeInBackground(
    sessionKey: string,
    reason: string,
    options: { discardPersistentState?: boolean } = {},
  ): void {
    const session = this.sessions.get(sessionKey)
    if (!session) return
    this.sessions.delete(sessionKey)
    clearIdleTimer(session)
    const closing = session.provider
      .close(reason, options)
      .catch((error) => {
        logger.warn('Failed to close ACP session', {
          sessionKey,
          reason,
          ...agentErrorLog(error),
        })
      })
      .finally(() => {
        if (this.evicting.get(sessionKey) === closing) {
          this.evicting.delete(sessionKey)
        }
      })
    this.evicting.set(sessionKey, closing)
  }

  /** Has a fresh process resume the saved session its agent lost. */
  private async replaceLostSession(
    input: AcpAgentStreamInput,
    prepare: () => Promise<void>,
  ): Promise<void> {
    const sessionKey = deriveAcpSessionKey(input.agent.id, input.conversationId)
    logger.warn('Restarting an ACP agent that lost its session', {
      agentId: input.agent.id,
      conversationId: input.conversationId,
    })
    const hadHistory = this.sessions.get(sessionKey)?.hasHistory ?? false
    await this.close(input.agent.id, input.conversationId)
    await prepare()
    // acpx also saved the message the agent refused, which is no proof that
    // the agent knows the conversation.
    const session = this.sessions.get(sessionKey)
    if (session) session.hasHistory &&= hadHistory
  }

  private async resetSession(
    sessionKey: string,
    store: AcpSessionStore,
  ): Promise<void> {
    const session = this.sessions.get(sessionKey)
    this.sessions.delete(sessionKey)
    if (session) {
      clearIdleTimer(session)
      await session.provider.close('resume-failed')
    }
    const record = await store.load(sessionKey)
    if (record) {
      // ACP session/close is optional and may itself fail for a stale session.
      // Ask ACPX to replace its local session on the next ensure, retaining
      // SQLite and the old record until the replacement is ready.
      await store.save({
        ...record,
        acpx: { ...record.acpx, reset_on_next_ensure: true },
      })
    }
  }

  /**
   * Ends an agent process that ignored a cancel, or hangs on a setting. Its
   * request is stuck inside acpx, which neither ends the turn nor runs the
   * next one, and closing the provider does not stop the process while that
   * request is open. Killing the process makes acpx end it as disconnected.
   * The session is dropped first, so the next turn starts a fresh process
   * that resumes the saved session record.
   */
  private async restartStuckSession(
    sessionKey: string,
    session: ActiveAcpSession,
  ): Promise<void> {
    if (this.sessions.get(sessionKey) === session) {
      this.sessions.delete(sessionKey)
    }
    clearIdleTimer(session)
    session.givenUp.abort(new Error('Roo ended this ACP agent'))
    const pids = new Set(session.pids)
    if (pids.size === 0) {
      try {
        const pid = (await session.store.load(sessionKey))?.pid
        if (pid !== undefined) pids.add(pid)
      } catch {
        // No record: nothing to kill; the turn still ends on Roo's side.
      }
    }
    let killed = false
    for (const pid of pids) {
      const kill = session.pids.has(pid) ? killTrackedChild : killOwnChild
      killed = kill(pid) || killed
    }
    logger.warn('Restarting an ACP agent that does not respond', {
      sessionKey,
      killed,
    })
    const closing = boundedBy(
      session.provider.close('unresponsive').catch(() => {}),
      this.cancelGraceMs,
    ).finally(() => {
      if (this.evicting.get(sessionKey) === closing) {
        this.evicting.delete(sessionKey)
      }
    })
    this.evicting.set(sessionKey, closing)
  }

  private scheduleIdleClose(
    sessionKey: string,
    session: ActiveAcpSession,
  ): void {
    clearIdleTimer(session)
    if (this.idleTimeoutMs <= 0) return
    session.idleTimer = setTimeout(() => {
      if (
        this.activeTurns.has(sessionKey) ||
        this.sessions.get(sessionKey) !== session
      ) {
        return
      }
      this.sessions.delete(sessionKey)
      session.idleTimer = null
      void session.provider.close('idle').catch((error) => {
        logger.warn('Failed to close idle ACP session', {
          sessionKey,
          ...agentErrorLog(error),
        })
      })
    }, this.idleTimeoutMs)
    const idleTimer = session.idleTimer as ReturnType<typeof setTimeout> & {
      unref?: () => void
    }
    idleTimer.unref?.()
  }
}

/** Whether the saved session was last put, or last seen, in such a mode. */
function isUnattended(
  record: AcpSessionRecord,
  policy: AcpAgentPolicy,
): boolean {
  const { desired_mode_id: saved, config_options: options } = record.acpx ?? {}
  // Any mode Roo set but the asking one: the agent's settings, which name the
  // unattended modes, may have changed since.
  if (saved) return saved !== policy.askingMode
  // Up to 0.0.200 Roo forgot the mode it had set. The CLI still reports it.
  const current = options?.find((option) => option.category === 'mode')
  return policy.fullAccessModeCandidates.some(
    (mode) => mode === current?.currentValue,
  )
}

// ACPX validates records on load; the only non-object variant is a resume marker.
function isAcpUserMessage(
  message: AcpSessionRecord['messages'][number],
): boolean {
  return typeof message !== 'string' && 'User' in message
}

/**
 * Fingerprint of everything in a policy that genuinely requires a new agent
 * process. The MCP lease header is excluded on purpose: it changes whenever
 * the browser context does, and restarting the agent for a fresh capability
 * token makes a custom agent re-open its workspace window on every message.
 */
function policyFingerprint(policy: AcpAgentPolicy): string {
  return JSON.stringify({
    ...policy,
    mcpServers: policy.mcpServers.map((server) =>
      'headers' in server ? { ...server, headers: undefined } : server,
    ),
  })
}

type AttemptOutcome = 'completed' | 'failed' | 'retry' | 'stalled'

interface AttemptResult {
  outcome: AttemptOutcome
  /** Text, reasoning or tool activity reached the user. */
  produced: boolean
  /** The agent ignored a cancel and its process was killed. */
  restarted: boolean
}

interface AttemptSupervisorOptions {
  write: (chunk: UIMessageChunk) => void
  canRecover: () => boolean
  /** The turn's own signal: Stop or "steer now". */
  stopSignal?: AbortSignal
  /** The agent asked the user something and cannot go on until they answer. */
  waitsForUser: () => boolean
  stallTimeoutMs: number
  graceMs: number
  /** Cancels the attempt's prompt (ACP session/cancel) after a stall. */
  nudge: () => void
  /** Called once a cancel is under way, with a promise for its end. */
  onCancelling: (settled: Promise<void>) => void
  /** Kills an agent that ignored the cancel. */
  restart: () => Promise<void>
}

/**
 * Forwards one attempt, holding its step envelope until work starts. A resume
 * failure can be hidden and retried only before any text/reasoning/tool
 * activity; that failed attempt is drained before its process is replaced.
 *
 * It also keeps the attempt from hanging the turn:
 * - Stop or "steer now" cancels the prompt. An agent that has not ended it
 *   within `graceMs` is restarted, and the attempt ends as aborted.
 * - No output for `stallTimeoutMs` while no tool call is open: the prompt is
 *   cancelled and the attempt ends as `stalled`, so the caller can send a
 *   continue message. An agent that ignores that cancel is restarted too.
 * After a restart the attempt waits one more grace period for acpx to end it,
 * then stops reading, so even an attempt acpx never ends cannot hold the turn.
 */
class AttemptSupervisor {
  private outcome: AttemptOutcome = 'completed'
  private hasOutput = false
  private produced = false
  private readonly pending: UIMessageChunk[] = []
  private readonly openTools = new Set<string>()
  private lastActivity = Date.now()
  private phase: 'running' | 'stopping' | 'nudged' = 'running'
  private cancelAt = 0
  private restartedAt = 0
  private sawAbort = false
  private abandon: () => void = () => {}
  private settle: () => void = () => {}
  private readonly settled = new Promise<void>((resolve) => {
    this.settle = resolve
  })

  constructor(private readonly options: AttemptSupervisorOptions) {}

  async run(stream: ReadableStream<UIMessageChunk>): Promise<AttemptResult> {
    const { stopSignal } = this.options
    const onStop = () => this.stop()
    if (stopSignal?.aborted) onStop()
    else stopSignal?.addEventListener('abort', onStop, { once: true })
    const timer = setInterval(() => this.check(), this.tickMs())
    const reader = stream.getReader()
    const abandoned = new Promise<'abandon'>((resolve) => {
      this.abandon = () => resolve('abandon')
    })
    try {
      let read = reader.read()
      while (true) {
        const next = await Promise.race([read, abandoned])
        if (next === 'abandon') {
          // acpx never ended the attempt even after its process was killed.
          void reader.cancel().catch(() => {})
          break
        }
        if (next.done) break
        read = reader.read()
        this.accept(next.value)
      }
    } finally {
      clearInterval(timer)
      stopSignal?.removeEventListener('abort', onStop)
      this.settle()
    }
    return this.finish()
  }

  private tickMs(): number {
    const shortest = Math.min(this.options.stallTimeoutMs, this.options.graceMs)
    return Math.max(5, Math.min(1_000, Math.floor(shortest / 4)))
  }

  private stop(): void {
    if (this.phase === 'nudged') {
      // Stop during a stall nudge: the cancel is already under way, and its
      // ending now belongs to the user.
      this.phase = 'stopping'
      return
    }
    this.beginCancel('stopping')
  }

  private beginCancel(next: 'stopping' | 'nudged'): void {
    if (this.phase !== 'running') return
    this.phase = next
    this.cancelAt = Date.now()
    this.options.onCancelling(this.settled)
    if (next === 'nudged') this.options.nudge()
  }

  private check(): void {
    const now = Date.now()
    if (this.options.waitsForUser()) this.lastActivity = now
    if (
      this.phase === 'running' &&
      this.openTools.size === 0 &&
      now - this.lastActivity >= this.options.stallTimeoutMs
    ) {
      this.beginCancel('nudged')
    }
    if (this.phase === 'running') return
    if (this.restartedAt === 0) {
      if (now - this.cancelAt < this.options.graceMs) return
      this.restartedAt = now
      void this.options.restart().catch(() => {})
    } else if (now - this.restartedAt >= this.options.graceMs) {
      this.abandon()
    }
  }

  private accept(chunk: UIMessageChunk): void {
    this.lastActivity = Date.now()
    trackToolChunk(chunk, this.openTools)
    if (this.outcome === 'retry' || this.dropped(chunk)) return
    if (
      chunk.type === 'error' &&
      !this.hasOutput &&
      this.options.canRecover()
    ) {
      this.outcome = 'retry'
      return
    }
    if (!this.hasOutput && chunk.type === 'start-step') {
      this.pending.push(chunk)
      return
    }
    if (isProgressChunk(chunk)) this.produced = true
    if (chunk.type === 'abort') this.sawAbort = true
    if (chunk.type === 'error') this.outcome = 'failed'
    this.hasOutput = true
    for (const prefix of this.pending.splice(0)) this.options.write(prefix)
    this.options.write(chunk)
  }

  /** Endings that belong to a cancel Roo made, not to the turn. */
  private dropped(chunk: UIMessageChunk): boolean {
    if (this.phase === 'nudged') {
      // The caller continues the interrupted step. Output that still arrives
      // is kept.
      return (
        chunk.type === 'abort' ||
        chunk.type === 'error' ||
        chunk.type === 'finish'
      )
    }
    // A killed agent reports a disconnect; the user stopped it.
    return this.phase === 'stopping' && chunk.type === 'error'
  }

  private finish(): AttemptResult {
    const restarted = this.restartedAt !== 0
    if (this.outcome === 'retry') {
      return { outcome: 'retry', produced: this.produced, restarted }
    }
    for (const prefix of this.pending) this.options.write(prefix)
    if (this.phase === 'stopping' && !this.sawAbort) {
      this.options.write({ type: 'abort' })
    }
    return {
      outcome: this.phase === 'nudged' ? 'stalled' : this.outcome,
      produced: this.produced,
      restarted,
    }
  }
}

/** Keeps the set of tool calls the agent reported as started, not finished. */
function trackToolChunk(chunk: UIMessageChunk, open: Set<string>): void {
  switch (chunk.type) {
    case 'tool-input-start':
    case 'tool-input-available':
      open.add(chunk.toolCallId)
      return
    case 'tool-output-available':
    case 'tool-output-error':
    case 'tool-output-denied':
    case 'tool-input-error':
      open.delete(chunk.toolCallId)
      return
  }
}

/** Text, reasoning or tool activity: proof the agent is working. */
function isProgressChunk(chunk: UIMessageChunk): boolean {
  return (
    chunk.type === 'text-delta' ||
    chunk.type === 'reasoning-delta' ||
    chunk.type.startsWith('tool-')
  )
}

/** `promise`, or a rejection with the abort reason as soon as `signal` aborts. */
function untilAborted<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    promise.catch(() => {})
    return Promise.reject(abortReason(signal))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/**
/**
 * Lifecycle hooks that keep `pids` to the agent processes still running, and
 * refuse new ones after `givenUp`, or once the agent is `deleted`: acpx would
 * start another for the next setting of an agent Roo has just ended, or after
 * a lost connection.
 */
function trackPids(
  pids: Set<number>,
  givenUp: AbortSignal,
  deleted: AbortSignal,
): AcpProcessLifecycle {
  return {
    onBeforeSpawn: () => {
      givenUp.throwIfAborted()
      deleted.throwIfAborted()
    },
    onSpawned: ({ pid }) => {
      pids.add(pid)
      liveAgentPids.add(pid)
      // Nobody waits any more for what a deleted agent starts.
      if (deleted.aborted) killTrackedChild(pid)
      givenUp.throwIfAborted()
    },
    onExit: ({ pid }) => {
      pids.delete(pid)
      liveAgentPids.delete(pid)
    },
  }
}

type SetupOutcome =
  | { kind: 'ready' }
  | { kind: 'failed'; error: unknown }
  | { kind: 'stalled' }
  | { kind: 'stopped' }

/** How `work` went within `ms`, or that `signal` stopped waiting for it. */
function settleWithin(
  work: Promise<unknown>,
  ms: number,
  signal?: AbortSignal,
): Promise<SetupOutcome> {
  return new Promise<SetupOutcome>((resolve) => {
    const done = (outcome: SetupOutcome) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(outcome)
    }
    const onAbort = () => done({ kind: 'stopped' })
    const timer = setTimeout(() => done({ kind: 'stalled' }), ms)
    // Before the early return: work given up on may still fail later.
    work.then(
      () => done({ kind: 'ready' }),
      (error: unknown) => done({ kind: 'failed', error }),
    )
    if (signal?.aborted) return done({ kind: 'stopped' })
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('Aborted', 'AbortError')
}

/** Resolves when `promise` settles or after `ms`, whichever is first. */
function boundedBy(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    promise.then(
      () => {
        clearTimeout(timer)
        resolve()
      },
      () => {
        clearTimeout(timer)
        resolve()
      },
    )
  })
}

/**
 * Ends an agent process acpx reported at spawn and has not reported as gone.
 * Windows has no `ps` for the parent check in `killOwnChild`, and a pid that
 * is still tracked does not need it.
 */
export function killTrackedChild(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  run: RunCommand = runQuietly,
): boolean {
  if (platform !== 'win32') return killOwnChild(pid)
  // Waits for taskkill: closing the provider first would end the parent and
  // leave taskkill no tree to follow.
  return run('taskkill', ['/T', '/F', '/PID', String(pid)]).status === 0
}

/**
 * Ends a process this server started, by pid, with the processes it started
 * in turn: an agent CLI may run its real work in a child (`opencode acp`
 * starts `opencode serve`), which would otherwise outlive it. The parent
 * check keeps a stale pid from a saved record (reused by an unrelated
 * process) from being hit.
 */
function killOwnChild(pid: number): boolean {
  if (!isOwnChild(pid)) return false
  const tree = [pid, ...descendantsOf(pid)]
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    return false
  }
  for (const child of tree.slice(1)) signalQuietly(child, 'SIGTERM')
  const force = setTimeout(() => {
    if (isOwnChild(pid)) signalQuietly(pid, 'SIGKILL')
    for (const child of tree.slice(1)) signalQuietly(child, 'SIGKILL')
  }, KILL_GRACE_MS)
  force.unref?.()
  return true
}

type RunCommand = (command: string, args: string[]) => { status: number | null }

const runQuietly: RunCommand = (command, args) =>
  spawnSync(command, args, {
    stdio: 'ignore',
    timeout: 5_000,
    windowsHide: true,
  })

/**
 * Ends every agent before the server exits. Most CLIs leave when their input
 * closes, but one that does not would keep working, unseen, after Roo quit.
 * Synchronous, because the server exits right after; the browser allows it
 * five seconds.
 */
export function endAllAgentProcesses(
  agents: readonly number[] = [...liveAgentPids],
  platform: NodeJS.Platform = process.platform,
  run: RunCommand = runQuietly,
): void {
  if (agents.length === 0) return
  if (platform === 'win32') {
    run('taskkill', [
      '/T',
      '/F',
      ...agents.flatMap((pid) => ['/PID', String(pid)]),
    ])
    return
  }
  const pids = agents
    .filter(isOwnChild)
    .flatMap((pid) => [pid, ...descendantsOf(pid)])
  for (const pid of pids) signalQuietly(pid, 'SIGTERM')
  const deadline = Date.now() + QUIT_GRACE_MS
  let left = stillRunning(pids)
  while (left.length > 0 && Date.now() < deadline) {
    Bun.sleepSync(50)
    left = stillRunning(left)
  }
  for (const pid of left) signalQuietly(pid, 'SIGKILL')
}

/** The pids that are running; one that ended but was not reaped is not. */
function stillRunning(pids: readonly number[]): number[] {
  if (pids.length === 0) return []
  const listing =
    spawnSync('/bin/ps', ['-o', 'pid=,stat=', '-p', pids.join(',')], {
      encoding: 'utf-8',
      timeout: 2_000,
    }).stdout ?? ''
  return listing
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter(([pid, stat]) => pid && stat && !stat.startsWith('Z'))
    .map(([pid]) => Number(pid))
}

function signalQuietly(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal)
  } catch {
    // Already gone.
  }
}

/** Every process below `pid` in the process tree, from one `ps` snapshot. */
function descendantsOf(pid: number): number[] {
  let listing: string
  try {
    listing =
      spawnSync('/bin/ps', ['-axo', 'pid=,ppid='], {
        encoding: 'utf-8',
        timeout: 2_000,
      }).stdout ?? ''
  } catch {
    return []
  }
  const children = new Map<number, number[]>()
  for (const line of listing.split('\n')) {
    const [child, parent] = line.trim().split(/\s+/).map(Number)
    if (!child || !parent) continue
    children.set(parent, [...(children.get(parent) ?? []), child])
  }
  const found: number[] = []
  const queue = [pid]
  while (queue.length) {
    for (const child of children.get(queue.shift() as number) ?? []) {
      found.push(child)
      queue.push(child)
    }
  }
  return found
}

function isOwnChild(pid: number): boolean {
  if (process.platform === 'win32' || !Number.isSafeInteger(pid) || pid <= 1) {
    return false
  }
  try {
    const result = spawnSync('/bin/ps', ['-o', 'ppid=', '-p', String(pid)], {
      encoding: 'utf-8',
      timeout: 2_000,
    })
    return Number(result.stdout?.trim()) === process.pid
  } catch {
    return false
  }
}

function clearIdleTimer(session: ActiveAcpSession): void {
  if (session.idleTimer) clearTimeout(session.idleTimer)
  session.idleTimer = null
}

function releaseOnEnd<T>(
  stream: ReadableStream<T>,
  release: () => void,
): ReadableStream<T> {
  const reader = stream.getReader()
  let released = false
  const releaseOnce = () => {
    if (released) return
    released = true
    release()
  }

  return new ReadableStream<T>({
    async pull(controller) {
      try {
        const result = await reader.read()
        if (result.done) {
          releaseOnce()
          controller.close()
          return
        }
        controller.enqueue(result.value)
      } catch (error) {
        releaseOnce()
        controller.error(error)
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason)
      } finally {
        releaseOnce()
      }
    },
  })
}

async function applySettings(
  provider: AcpxProvider,
  policy: AcpAgentPolicy,
  agent: AcpAgentDefinition,
  session?: ActiveAcpSession,
): Promise<void> {
  if (policy.fullAccess) {
    await applyFullAccess(provider, policy)
  } else {
    await applyAskingMode(provider, policy)
  }
  // Some agents reset the effort when the model changes, and only the new
  // model knows which efforts it accepts, so switch the model first.
  await applyRequestedModel(provider, agent.modelId)
  await applyReasoningEffort(provider, agent, session)
}

/** Starts the agent, which is or may be OpenCode, so that it asks. */
async function startAsking(
  { agentProcessEnv }: AcpAgentPolicy,
  asking: OpenCodeAsking,
): Promise<AcpxAgentStart> {
  const start = await startOpenCodeAsking(asking)
  return { ...start, env: addSpawnEnv(agentProcessEnv, start.env) }
}

async function applyFullAccess(
  provider: AcpxProvider,
  policy: AcpAgentPolicy,
): Promise<void> {
  if (policy.fullAccessModeCandidates.length === 0) {
    // No bypass mode configured (common for custom agents). Run in the agent's
    // own default permission mode rather than forcing one.
    return
  }
  if (!provider.runtime.setMode) {
    throw new RooAgentError(
      `ACP adapter ${policy.adapter} has no full-access mode`,
    )
  }

  let lastError: unknown
  for (const mode of policy.fullAccessModeCandidates) {
    try {
      await provider.setMode(mode)
      return
    } catch (error) {
      lastError = error
    }
  }

  throw new RooAgentError(
    `Unable to enable full access for ${policy.adapter}`,
    {
      cause: lastError,
    },
  )
}

/**
 * Puts the CLI in the mode where it asks before it changes something, for
 * Auto and Manual. Sent before every message: a CLI's own default may let an
 * automatic reviewer answer, and a session resumed after Full access is still
 * in its unattended mode. A CLI that refuses is not used at all.
 */
async function applyAskingMode(
  provider: AcpxProvider,
  policy: AcpAgentPolicy,
): Promise<void> {
  if (!policy.askingMode) return
  try {
    if (!provider.runtime.setMode) throw new Error('No mode control')
    await provider.setMode(policy.askingMode)
  } catch (error) {
    logger.error('ACP agent could not be put in its asking mode', {
      adapter: policy.adapter,
      mode: policy.askingMode,
      ...agentErrorLog(error),
    })
    // A saved session's agent is only started for this setting. Why it could
    // not start is told to the user where every failed start is.
    if (isStartFailure(error) || isSignedOut(error)) throw error
    throw new AcpAgentPreparationError(ACP_CANNOT_ASK_MESSAGE, { cause: error })
  }
}

/** Adds a paragraph of Roo's own to the reply. */
function writeText(
  writer: UIMessageStreamWriter<UIMessage>,
  message: string,
): void {
  const id = crypto.randomUUID()
  writer.write({ type: 'text-start', id })
  writer.write({ type: 'text-delta', id, delta: message })
  writer.write({ type: 'text-end', id })
}

function resolveReasoningEffortKey(agent: AcpAgentDefinition): string {
  if (agent.type === 'custom') {
    return agent.customConfig?.reasoningEffortKey ?? 'effort'
  }
  return agent.type === 'codex' ? 'reasoning_effort' : 'effort'
}

async function applyReasoningEffort(
  provider: AcpxProvider,
  agent: AcpAgentDefinition,
  session?: ActiveAcpSession,
): Promise<void> {
  if (!agent.reasoningEffort || !provider.runtime.setConfigOption) return
  const key = resolveReasoningEffortKey(agent)
  try {
    await provider.setConfigOption(key, agent.reasoningEffort)
    if (session) {
      session.appliedEffort = { key, value: agent.reasoningEffort }
    }
  } catch (error) {
    logger.warn('ACP reasoning effort was rejected', {
      agentId: agent.id,
      adapter: agent.type,
      reasoningEffort: agent.reasoningEffort,
      ...agentErrorLog(error, { agentName: agent.name }),
    })
  }
}

/**
 * Applies the conversation's chosen model to a session that already exists.
 *
 * A persistent ACP session is reused across turns, and the runtime only reads
 * `sessionOptions.model` when it creates the session. A model chosen after the
 * session was warmed therefore never reached the CLI, which quietly stayed on
 * its own default (for OpenCode, a free model whose quota runs out). This
 * switches the live session explicitly, and does nothing when the agent
 * advertises no models (there is nothing to switch) or already runs the
 * requested one. When the switch is refused it throws AcpAgentModelError, so
 * the turn fails with a clear message instead of running on a model the user
 * did not pick.
 */
async function applyRequestedModel(
  provider: AcpxProvider,
  requestedModelId: string | undefined,
): Promise<void> {
  const modelId = requestedModelId?.trim()
  if (!modelId) return
  let models: Awaited<ReturnType<AcpxProvider['getModels']>>
  let statusKnown = true
  try {
    models = await provider.getModels()
  } catch (error) {
    // Without status the current model is unknown, so try the switch anyway:
    // it either succeeds or fails the turn below, never runs silently.
    statusKnown = false
    logger.warn('ACP model status was unavailable', {
      modelId,
      ...agentErrorLog(error),
    })
  }
  if (statusKnown && !models) return
  if (models?.currentModelId === modelId) return
  try {
    await provider.setModel(modelId)
  } catch (error) {
    throw refusedModel(modelId, error)
  }
  logger.info('ACP model switched for the live session', { modelId })
}

function refusedModel(modelId: string, cause: unknown): AcpAgentModelError {
  logger.warn('ACP model switch was rejected', {
    modelId,
    ...agentErrorLog(cause),
  })
  return new AcpAgentModelError(modelId, { cause })
}

/**
 * Whether a session could not be created because of the model it was given.
 * acpx refuses a model the agent does not list. Claude Code is asked anyway,
 * and acpx has no code for its refusal, only these two messages.
 */
function isModelRefusal(error: unknown): boolean {
  return (
    isRequestedModelUnsupportedError(error) ||
    (error instanceof Error &&
      /^(Failed|Agent rejected) session\/set_(model|config_option) for model "/.test(
        error.message,
      ))
  )
}

/** An error whose message was written for the user. */
function isRuntimeError(
  error: unknown,
): error is AcpAgentModelError | AcpAgentPreparationError {
  return (
    error instanceof AcpAgentModelError ||
    error instanceof AcpAgentPreparationError
  )
}

// ACPX uses these detail codes only before a prompt can execute. Other
// failures (auth, quota, tool errors) must surface without replaying the turn.
function isResumeFailure(error: unknown): boolean {
  const visited = new Set<unknown>()
  while (error && typeof error === 'object' && !visited.has(error)) {
    visited.add(error)
    const detail = 'detailCode' in error ? error.detailCode : undefined
    if (
      detail === 'SESSION_RESUME_REQUIRED' ||
      detail === 'SESSION_MODE_REPLAY_FAILED' ||
      detail === 'SESSION_MODEL_REPLAY_FAILED' ||
      detail === 'SESSION_CONFIG_OPTION_REPLAY_FAILED'
    )
      return true
    error = 'cause' in error ? error.cause : undefined
  }
  return false
}

/**
 * Whether the agent answered that it no longer has the session. An adapter
 * outlives the CLI it runs, and once that has died it refuses everything for
 * the session, before any work. Claude Code's adapter has two such answers:
 * the session is unknown when the CLI crashed, and "has ended" when it quit.
 */
function isLostSession(error: unknown): boolean {
  return errorChain(error).some(
    ({ code, message }) =>
      code === 'NO_SESSION' ||
      code === -32002 ||
      /session has ended/i.test(String(message)),
  )
}

async function convertHistory(messages: UIMessage[]): Promise<ModelMessage[]> {
  try {
    // An entry without its text converts, but then fails the whole turn.
    const readable = messages
      .map((message) =>
        Array.isArray(message.parts)
          ? { ...message, parts: partsOf(message) }
          : message,
      )
      .filter((message) => message.parts?.length !== 0)
    return await convertToModelMessages(readable, {
      ignoreIncompleteToolCalls: true,
    })
  } catch (error) {
    const latest = latestUserTurn(messages)
    if (latest.length === messages.length) throw error
    // Legacy display records can outlive their message schema. Keep the user's
    // new request usable even when the old transcript cannot be replayed.
    logger.warn('Continuing ACP turn without incompatible saved history')
    return convertToModelMessages(latest)
  }
}

function isImagePart(part: UIMessage['parts'][number]): part is FileUIPart {
  return part.type === 'file' && part.mediaType.startsWith('image/')
}

async function withImagesAsText(
  message: UIMessage,
  signal: AbortSignal | undefined,
): Promise<UIMessage> {
  const parts = partsOf(message)
  const images = parts.filter(isImagePart)
  if (images.length === 0) return message
  const prepared = await prepareAttachments(
    images.map(({ filename, mediaType, url }) => ({
      name: filename,
      mediaType,
      data: url,
    })),
    { imagesSupported: false, signal },
  )
  return {
    ...message,
    parts: [
      ...parts.filter((part) => !isImagePart(part)),
      { type: 'text', text: formatAttachmentsForPrompt(prepared) },
    ],
  }
}

/** Puts Roo's instructions in front of the last user message. */
function withInstructions(
  messages: UIMessage[],
  instructions: string | undefined,
): UIMessage[] {
  const index = messages.findLastIndex((message) => message.role === 'user')
  const target = messages[index]
  if (!instructions || !target) return messages
  const text = `[Instructions from Roo]\n${instructions}\n[End of instructions]\n\n`
  return messages.with(index, {
    ...target,
    parts: [{ type: 'text', text }, ...partsOf(target)],
  })
}

function startFailureContext(agent: AcpAgentDefinition): StartFailureContext {
  return { agentName: agent.name, workingDirectory: agent.workingDirectory }
}

function acpUiErrorMessage(
  error: unknown,
  context: StartFailureContext,
): string {
  if (isRuntimeError(error)) return error.message
  if (isStartFailure(error)) return describeStartFailure(error, context)
  if (isSignedOut(error)) return signedOutMessage(context.agentName)
  return error instanceof AcpxError
    ? describeTurnFailure(error)
    : 'The ACP agent failed to respond.'
}
