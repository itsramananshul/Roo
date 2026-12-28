import type {
  AcpPermissionDecision,
  AcpPermissionRequest,
  AcpProcessLifecycle,
  AcpRuntime,
  AcpRuntimeAvailableCommand,
  AcpRuntimeDoctorReport,
  AcpRuntimeEvent,
  AcpRuntimeHandle,
  AcpRuntimeSessionModels,
  AcpRuntimeSessionUsage,
  AcpRuntimeStatus,
  AcpRuntimeTurnResult,
  AcpRuntimeTurnResultError,
  AcpRuntimeUsageBreakdown,
  AcpRuntimeUsageCost,
  AcpSessionStore,
  SessionAgentOptions,
  SystemPromptOption,
} from 'acpx/runtime'

export type AcpxPermissionMode = 'approve-all' | 'approve-reads' | 'deny-all'
export type AcpxNonInteractivePermissions = 'deny' | 'fail'
export type AcpxSessionMode = 'persistent' | 'oneshot'

export interface AcpxMcpServerStdio {
  type: 'stdio'
  name: string
  command: string
  args?: string[]
  env?: Record<string, string>
}

export interface AcpxMcpServerHttp {
  type: 'http' | 'sse'
  name: string
  url: string
  headers?: Record<string, string>
}

export type AcpxMcpServerConfig = AcpxMcpServerStdio | AcpxMcpServerHttp

/** What an agent sent while no turn was running, as ACP words it. */
export interface AcpxIdleUpdate {
  sessionUpdate: string
  content?: unknown
}

export interface AcpxProviderSettings {
  agent: string
  cwd?: string
  sessionKey?: string
  sessionMode?: AcpxSessionMode
  permissionMode?: AcpxPermissionMode
  nonInteractivePermissions?: AcpxNonInteractivePermissions
  /**
   * Async callback invoked when the agent issues a per-call permission
   * request (e.g. write, shell, delete). Return a decision to gate the
   * call with host UI. Return `undefined` to fall through to the
   * existing `permissionMode` + `nonInteractivePermissions` logic.
   *
   * The callback is invoked while the agent is paused mid-turn waiting
   * for the JSON-RPC response — resolve quickly or honor the abort
   * signal so the agent doesn't hang.
   *
   * Note: this option is *only* honored when `runtime` is left
   * undefined (so the provider builds its own runtime). When the host
   * passes a pre-built `runtime`, the callback must be set on that
   * runtime directly.
   */
  onPermissionRequest?: (
    req: AcpPermissionRequest,
    ctx: { signal: AbortSignal },
  ) => Promise<AcpPermissionDecision | undefined>
  /**
   * Whether the agent may have the client write files (`fs`) or run commands
   * (`terminal`) for it. The client does that without a permission request,
   * so a host that asks the user turns both off and the agent uses its own
   * tools. Default on. Only honored when `runtime` is left undefined.
   */
  fs?: boolean
  terminal?: boolean
  mcpServers?: AcpxMcpServerConfig[]
  agentRegistryOverrides?: Record<string, string | string[]>
  /**
   * Variables added to the agent process's environment. Unlike values in the
   * agent's argv they are not visible in process listings and are not saved
   * with the session. Only honored when `runtime` is left undefined.
   */
  agentProcessEnv?: Record<string, string>
  stateDir?: string
  /**
   * Where session records are kept instead of files under `stateDir`. Only
   * honored when `runtime` is left undefined.
   */
  sessionStore?: AcpSessionStore
  resumeSessionId?: string
  turnTimeoutMs?: number
  /**
   * Observer for the agent processes the provider's runtime spawns: the
   * host learns each pid as soon as it exists (before any session record),
   * so it can stop a CLI that hangs during start-up. Only honored when
   * `runtime` is left undefined, like `onPermissionRequest`.
   */
  processLifecycle?: AcpProcessLifecycle
  runtime?: AcpRuntime
  /**
   * Per-session agent options forwarded to `AcpRuntime.ensureSession`.
   * Applied when a fresh ACP session is created; ignored when an existing
   * persistent session is reused (system prompts are fixed at newSession
   * time). To apply a different `systemPrompt` for the same workspace,
   * use a distinct `sessionKey`. Calling `close()` does not help here —
   * it keeps the persistent record, so the next `ensureSession` reloads
   * it and re-applies the original options.
   */
  sessionOptions?: SessionAgentOptions
  /**
   * Settings for Claude Code, sent with every session that is opened or
   * opened again. They count like its `--settings` flag: above the user's and
   * the project's own files. Never saved with the session.
   */
  claudeSettings?: Record<string, unknown>
  /**
   * False: Claude Code writes no transcript of the session. Such a session
   * ends with its process and cannot be opened again.
   */
  claudeTranscript?: false
  /**
   * Called before each start of the agent process, also when the runtime
   * starts it again by itself. No prompt is sent before that start is ready.
   */
  onAgentStart?: () => Promise<AcpxAgentStart>
  /**
   * Called with what the agent sends between its turns, such as the answer to
   * a background task. The session record holds the same, but shortened. Only
   * honored when `runtime` is left undefined.
   */
  onIdleUpdate?: (sessionKey: string, update: AcpxIdleUpdate) => void
  _internal?: {
    generateId?: () => string
    now?: () => Date
  }
}

/** One start of the agent process; see `onAgentStart`. */
export interface AcpxAgentStart {
  /** Added to the environment of this one process. */
  env: Record<string, string>
  /**
   * Awaited before each prompt, once the agent has opened its session. A
   * rejection fails the turn and the prompt is not sent.
   *
   * @param agentName What the agent called itself in the ACP handshake.
   */
  ready(agentName?: string, signal?: AbortSignal): Promise<void>
}

/** A tool call the agent reported, as `provider.getToolCall` returns it. */
export type AcpxToolCall = Extract<AcpRuntimeEvent, { type: 'tool_call' }>

export interface AcpxLanguageModelOptions {
  sessionKey?: string
  agent?: string
  mode?: string
}

/**
 * Point-in-time snapshot of `usage_update` data observed during a turn.
 * Emitted on `provider.events` so multiple subscribers (UI bar,
 * telemetry, auto-compact watcher) can react independently of which
 * stream is currently consuming the AI SDK output.
 */
export interface AcpxUsageSnapshot {
  /** Tokens currently in context — left half of a usage bar. */
  used?: number
  /** Total context window size in tokens — right half of a usage bar. */
  size?: number
  /** Agent-reported cumulative cost. Only present when the agent emits it. */
  cost?: AcpRuntimeUsageCost
  /**
   * Per-turn token breakdown when the agent populates ACP's
   * `_meta.usage` (Claude Code does; not every adapter does).
   */
  breakdown?: AcpRuntimeUsageBreakdown
  /** Wall-clock time at which the event was observed (`Date.now()`). */
  at: number
  /** Logical session that emitted the event. */
  sessionKey: string
}

export type {
  AcpPermissionDecision,
  AcpPermissionRequest,
  AcpRuntime,
  AcpRuntimeAvailableCommand,
  AcpRuntimeDoctorReport,
  AcpRuntimeEvent,
  AcpRuntimeHandle,
  AcpRuntimeSessionModels,
  AcpRuntimeSessionUsage,
  AcpRuntimeStatus,
  AcpRuntimeTurnResult,
  AcpRuntimeTurnResultError,
  AcpRuntimeUsageBreakdown,
  AcpRuntimeUsageCost,
  SessionAgentOptions,
  SystemPromptOption,
}
