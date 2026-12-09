/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { join } from 'node:path'
import {
  AcpxError,
  type AcpxProvider,
  type AcpxProviderSettings,
  createAcpxProvider,
} from '@browseros/acpx-ai-provider'
import type { ChatAccessMode } from '@browseros/shared/schemas/agent'
import type { BrowserContext } from '@browseros/shared/schemas/browser-context'
import { type AcpSessionRecord, createFileSessionStore } from 'acpx/runtime'
import {
  convertToModelMessages,
  createUIMessageStream,
  type ModelMessage,
  stepCountIs,
  streamText,
  type UIMessage,
  type UIMessageChunk,
} from 'ai'
import { getBrowserosDir } from '../../browseros-dir'
import { logger } from '../../logger'
import type { AcpAgentDefinition } from '../agent-types'
import { deriveAcpSessionKey } from '../storage/acp-agent-store'
import { type AcpAgentPolicy, buildAcpAgentPolicy } from './acp-agent-policy'
import { ensureAcpWorkspace } from './browseros-instructions'

export interface AcpAgentRuntimeOptions {
  serverPort: number
  resourcesDir?: string | null
  browserosDir?: string
  stateDir?: string
  idleTimeoutMs?: number
  /** Most idle agent processes kept alive; see MAX_IDLE_ACP_SESSIONS. */
  maxIdleSessions?: number
  createProvider?: (settings: AcpxProviderSettings) => AcpxProvider
}

export interface AcpAgentStreamInput {
  agent: AcpAgentDefinition
  conversationId: string
  browserToolLeaseToken: string
  readOnly: boolean
  /** Autonomy for this turn. Defaults to `full`. */
  accessMode?: ChatAccessMode
  messages: UIMessage[]
  browserContext?: BrowserContext
  abortSignal?: AbortSignal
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
  'messages' | 'onFinish'
>

interface ActiveAcpSession {
  provider: AcpxProvider
  policyFingerprint: string
  hasHistory: boolean
  idleTimer: ReturnType<typeof setTimeout> | null
}

// ACP processes stay warm for as long as the app runs. There is no idle
// deadline: resuming a conversation must never pay a cold start, and a closed
// session loses the CLI's own context. `idleTimeoutMs` remains overridable for
// tests that need deterministic teardown.
const DEFAULT_IDLE_TIMEOUT_MS = 0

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

export class AcpAgentSessionBusyError extends Error {
  constructor() {
    super('An ACP turn is already running for this conversation')
    this.name = 'AcpAgentSessionBusyError'
  }
}

export class AcpAgentPreparationError extends Error {
  constructor(message = 'Unable to start the ACP agent.') {
    super(message)
    this.name = 'AcpAgentPreparationError'
  }
}

/**
 * The conversation asked for a model the agent would not switch to. The turn
 * fails with this message rather than running on the CLI's default model,
 * which the user did not choose and may not be able to pay for.
 */
export class AcpAgentModelError extends Error {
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
  private readonly browserosDir: string
  private readonly stateDir: string
  private readonly idleTimeoutMs: number
  private readonly maxIdleSessions: number
  private readonly createProvider: (
    settings: AcpxProviderSettings,
  ) => AcpxProvider
  private readonly sessions = new Map<string, ActiveAcpSession>()
  private readonly activeTurns = new Set<string>()
  /** Session keys currently being prepared by `warm`, so a turn can await them. */
  private readonly warming = new Map<string, Promise<void>>()
  /**
   * Evicted sessions whose process is still shutting down. A new message to
   * the same conversation waits for the close before resuming the session, so
   * two runtimes never hold the same acpx record at once.
   */
  private readonly evicting = new Map<string, Promise<void>>()
  private workspaceReady?: Promise<string>

  // Materialize the single shared ACP workspace (CLAUDE.md / AGENTS.md) once and
  // reuse it for every conversation.
  private ensureWorkspace(): Promise<string> {
    this.workspaceReady ??= ensureAcpWorkspace(this.browserosDir)
    return this.workspaceReady
  }

  constructor(options: AcpAgentRuntimeOptions) {
    this.serverPort = options.serverPort
    this.resourcesDir = options.resourcesDir ?? null
    this.browserosDir = options.browserosDir ?? getBrowserosDir()
    this.stateDir =
      options.stateDir ?? join(this.browserosDir, 'agents', 'acp-sessions')
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
    this.maxIdleSessions = options.maxIdleSessions ?? MAX_IDLE_ACP_SESSIONS
    this.createProvider = options.createProvider ?? createAcpxProvider
  }

  async stream(
    input: AcpAgentStreamInput,
  ): Promise<ReadableStream<UIMessageChunk>> {
    const sessionKey = deriveAcpSessionKey(input.agent.id, input.conversationId)
    if (this.activeTurns.has(sessionKey)) {
      throw new AcpAgentSessionBusyError()
    }
    this.activeTurns.add(sessionKey)

    let createdSession = false
    let streamStarted = false

    try {
      // A pre-warm may be starting this exact session. Wait for it instead of
      // preparing a second process for the same conversation.
      const pendingWarm = this.warming.get(sessionKey)
      if (pendingWarm) await pendingWarm.catch(() => {})

      let session: ActiveAcpSession
      let recovered = false
      const prepare = async () => {
        input.abortSignal?.throwIfAborted()
        const begun = await this.beginSession(input)
        session = begun.session
        createdSession ||= begun.created
        input.abortSignal?.throwIfAborted()
      }
      const canRecover = (error: unknown) =>
        !recovered && !input.abortSignal?.aborted && isResumeFailure(error)
      const recover = async (error: unknown) => {
        if (!canRecover(error)) throw error
        recovered = true
        logger.warn('Starting a fresh ACP session after resume failed', {
          agentId: input.agent.id,
          conversationId: input.conversationId,
        })
        await this.resetSession(sessionKey)
        await prepare()
        session.hasHistory = false
      }
      try {
        await prepare()
      } catch (error) {
        await recover(error)
      }

      // One UI response spans a possible pre-prompt resume retry. The failed
      // attempt must not create an empty assistant reply or persist its error.
      const responseId = crypto.randomUUID()
      let failed = false
      const stream = createUIMessageStream<UIMessage>({
        originalMessages: input.messages,
        generateId: () => responseId,
        execute: async ({ writer }) => {
          writer.write({ type: 'start', messageId: responseId })
          while (true) {
            input.abortSignal?.throwIfAborted()
            const messages = session.hasHistory
              ? latestUserTurn(input.messages)
              : input.messages
            const modelMessages = await convertHistory(messages)
            let turnError: unknown
            const result = streamText({
              model: session.provider.languageModel(),
              messages: modelMessages,
              abortSignal: input.abortSignal,
              stopWhen: stepCountIs(1),
              onError: ({ error }) => {
                turnError = error
              },
            })
            const outcome = await forwardAttempt(
              result.toUIMessageStream({
                sendStart: false,
                onError: (error) => {
                  turnError = error
                  return acpUiErrorMessage(error)
                },
              }),
              (chunk) => writer.write(chunk),
              () => canRecover(turnError),
            )
            if (outcome === 'retry') {
              await recover(turnError)
              continue
            }
            failed = outcome === 'failed'
            return
          }
        },
        onFinish: async ({ messages, isAborted }) => {
          if (!failed && !isAborted) session.hasHistory = true
          await input.onFinish?.({ messages, isAborted })
        },
        onError: (error) => {
          failed = true
          logger.error('ACP agent stream failed', {
            agentId: input.agent.id,
            conversationId: input.conversationId,
            error: error instanceof Error ? error.message : String(error),
          })
          return acpUiErrorMessage(error)
        },
      })
      streamStarted = true
      return releaseOnEnd(stream, () => {
        this.activeTurns.delete(sessionKey)
        const active = this.sessions.get(sessionKey)
        if (active) this.scheduleIdleClose(sessionKey, active)
        this.evictIdleSessions()
      })
    } catch (error) {
      if (createdSession) {
        await this.close(input.agent.id, input.conversationId).catch(() => {})
      }
      logger.error('ACP agent preparation failed', {
        agentId: input.agent.id,
        conversationId: input.conversationId,
        error: error instanceof Error ? error.message : String(error),
      })
      throw new AcpAgentPreparationError(
        error instanceof AcpAgentModelError ? error.message : undefined,
      )
    } finally {
      if (!streamStarted) this.activeTurns.delete(sessionKey)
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

    let createdSession = false
    const pending = (async () => {
      try {
        const begun = await this.beginSession(input)
        createdSession = begun.created
        this.scheduleIdleClose(sessionKey, begun.session)
      } catch (error) {
        if (createdSession) {
          await this.close(input.agent.id, input.conversationId).catch(() => {})
        }
        throw error
      }
    })()
    this.warming.set(sessionKey, pending)
    try {
      await pending
    } finally {
      this.warming.delete(sessionKey)
      this.evictIdleSessions()
    }
  }

  /**
   * Builds the session policy, acquires (or creates) the process and applies the
   * per-turn provider settings. Shared by a warmed session and a real turn so
   * both produce the same policy fingerprint.
   */
  private async beginSession(input: AcpAgentWarmInput): Promise<{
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
      browserosDir: this.browserosDir,
    })
    const acquired = await this.acquireSession(policy)
    // Full access is the product default; the narrower modes deliberately
    // leave the CLI in its own guarded mode instead of granting it.
    if (policy.fullAccess) {
      await applyFullAccess(acquired.session.provider, policy)
    }
    await applyReasoningEffort(acquired.session.provider, input.agent)
    await applyRequestedModel(acquired.session.provider, input.agent.modelId)
    return acquired
  }

  async close(
    agentId: string,
    conversationId: string,
    options: { discardPersistentState?: boolean } = {},
  ): Promise<boolean> {
    const sessionKey = deriveAcpSessionKey(agentId, conversationId)
    const session = this.sessions.get(sessionKey)
    if (!session) return false
    this.sessions.delete(sessionKey)
    clearIdleTimer(session)
    await session.provider.close('close', options)
    return true
  }

  async closeAllForAgent(
    agentId: string,
    options: { discardPersistentState?: boolean } = {},
  ): Promise<number> {
    const prefix = `acp:${agentId}:`
    const sessionKeys = [...this.sessions.keys()].filter((key) =>
      key.startsWith(prefix),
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

  private async acquireSession(
    policy: AcpAgentPolicy,
  ): Promise<{ session: ActiveAcpSession; created: boolean }> {
    const fingerprint = policyFingerprint(policy)
    const existing = this.sessions.get(policy.sessionKey)
    if (existing?.policyFingerprint === fingerprint) {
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
      await existing.provider.close('policy-change')
    }

    await this.evicting.get(policy.sessionKey)
    const provider = this.createProvider({
      agent: policy.adapter,
      cwd: policy.cwd,
      sessionKey: policy.sessionKey,
      sessionMode: 'persistent',
      stateDir: this.stateDir,
      agentRegistryOverrides: policy.agentRegistryOverrides,
      permissionMode: 'approve-all',
      nonInteractivePermissions: 'deny',
      mcpServers: policy.mcpServers,
      sessionOptions: policy.sessionOptions,
    })

    let hasHistory: boolean
    try {
      await provider.prepare()
      const persistedRecord = await createFileSessionStore({
        stateDir: this.stateDir,
      }).load(policy.sessionKey)
      // An agent may emit startup notices during prepare(). Only user turns
      // prove it has conversation context; otherwise seed it from SQLite.
      hasHistory = persistedRecord?.messages.some(isAcpUserMessage) ?? false
    } catch (error) {
      await provider.close('prepare-failed').catch(() => {})
      throw error
    }

    const session = {
      provider,
      policyFingerprint: fingerprint,
      hasHistory,
      idleTimer: null,
    }
    this.sessions.set(policy.sessionKey, session)
    this.evictIdleSessions()
    return { session, created: true }
  }

  /**
   * Closes the least recently used idle sessions beyond `maxIdleSessions`.
   *
   * Only sessions with no turn in flight and no warm-up in progress count as
   * idle; a busy session is skipped, never closed, so eviction cannot cut off
   * a running turn or a process a turn is about to use. Closing releases the
   * process but keeps acpx's persistent record, so `acquireSession` resumes it
   * on the conversation's next message.
   */
  private evictIdleSessions(): void {
    const idle = [...this.sessions.keys()].filter(
      (key) => !this.activeTurns.has(key) && !this.warming.has(key),
    )
    const excess = idle.length - this.maxIdleSessions
    for (const sessionKey of idle.slice(0, Math.max(0, excess))) {
      const session = this.sessions.get(sessionKey)
      if (!session) continue
      this.sessions.delete(sessionKey)
      clearIdleTimer(session)
      const closing = session.provider
        .close('evicted')
        .catch((error) => {
          logger.warn('Failed to close evicted ACP session', {
            sessionKey,
            error: error instanceof Error ? error.message : String(error),
          })
        })
        .finally(() => {
          if (this.evicting.get(sessionKey) === closing) {
            this.evicting.delete(sessionKey)
          }
        })
      this.evicting.set(sessionKey, closing)
    }
  }

  private async resetSession(sessionKey: string): Promise<void> {
    const session = this.sessions.get(sessionKey)
    this.sessions.delete(sessionKey)
    if (session) {
      clearIdleTimer(session)
      await session.provider.close('resume-failed')
    }
    const store = createFileSessionStore({ stateDir: this.stateDir })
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
          error: error instanceof Error ? error.message : String(error),
        })
      })
    }, this.idleTimeoutMs)
    const idleTimer = session.idleTimer as ReturnType<typeof setTimeout> & {
      unref?: () => void
    }
    idleTimer.unref?.()
  }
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

/**
 * Forward one attempt, holding its step envelope until work starts. A resume
 * failure can be hidden and retried only before any text/reasoning/tool activity;
 * drain that failed attempt before replacing its agent process.
 */
async function forwardAttempt(
  stream: ReadableStream<UIMessageChunk>,
  write: (chunk: UIMessageChunk) => void,
  canRecover: () => boolean,
): Promise<'completed' | 'failed' | 'retry'> {
  let outcome: 'completed' | 'failed' | 'retry' = 'completed'
  let hasOutput = false
  const pending: UIMessageChunk[] = []
  for await (const chunk of stream) {
    if (outcome === 'retry') continue
    if (chunk.type === 'error' && !hasOutput && canRecover()) {
      outcome = 'retry'
      continue
    }
    if (!hasOutput && chunk.type === 'start-step') {
      pending.push(chunk)
      continue
    }
    hasOutput = true
    for (const prefix of pending.splice(0)) write(prefix)
    if (chunk.type === 'error') outcome = 'failed'
    write(chunk)
  }
  if (outcome !== 'retry') {
    for (const prefix of pending) write(prefix)
  }
  return outcome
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
    throw new Error(`ACP adapter ${policy.adapter} has no full-access mode`)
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

  throw new Error(`Unable to enable full access for ${policy.adapter}`, {
    cause: lastError,
  })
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
): Promise<void> {
  if (!agent.reasoningEffort || !provider.runtime.setConfigOption) return
  const key = resolveReasoningEffortKey(agent)
  try {
    await provider.setConfigOption(key, agent.reasoningEffort)
  } catch (error) {
    logger.warn('ACP reasoning effort was rejected', {
      agentId: agent.id,
      adapter: agent.type,
      reasoningEffort: agent.reasoningEffort,
      error: error instanceof Error ? error.message : String(error),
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
      error: error instanceof Error ? error.message : String(error),
    })
  }
  if (statusKnown && !models) return
  if (models?.currentModelId === modelId) return
  try {
    await provider.setModel(modelId)
  } catch (error) {
    logger.warn('ACP model switch was rejected', {
      modelId,
      error: error instanceof Error ? error.message : String(error),
    })
    throw new AcpAgentModelError(modelId, { cause: error })
  }
  logger.info('ACP model switched for the live session', { modelId })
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

async function convertHistory(messages: UIMessage[]): Promise<ModelMessage[]> {
  try {
    return await convertToModelMessages(messages, {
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

function latestUserTurn(messages: UIMessage[]): UIMessage[] {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role === 'user') return [message]
  }
  return []
}

function acpUiErrorMessage(error: unknown): string {
  return error instanceof AcpxError
    ? error.message
    : 'The ACP agent failed to respond.'
}
