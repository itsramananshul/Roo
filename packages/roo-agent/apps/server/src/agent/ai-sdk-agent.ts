import { devToolsMiddleware } from '@ai-sdk/devtools'
import type {
  LanguageModelV4,
  LanguageModelV4Middleware,
} from '@ai-sdk/provider'
import {
  type BrowserOutputFileAccess,
  createBrowserOutputFileAccess,
} from '@roo/browser-mcp/output-file'
import { AGENT_LIMITS } from '@roo/shared/constants/limits'
import type { BrowserContext } from '@roo/shared/schemas/browser-context'
import {
  isLoopFinished,
  type LanguageModel,
  type ModelMessage,
  type Tool,
  ToolLoopAgent,
  type ToolSet,
  type UIMessage,
  wrapLanguageModel,
} from 'ai'
import { logger } from '../lib/logger'
import { SlowAppCalls } from '../lib/slow-app-calls'
import { buildComputeToolSet } from '../tools/compute/ai-sdk-tools'
import { type CodeApproval, codeApproval } from '../tools/compute/code-approval'
import { buildFilesystemToolSet } from '../tools/filesystem/build-toolset'
import { createFindTool } from '../tools/filesystem/find'
import { createGrepTool } from '../tools/filesystem/grep'
import { createLsTool } from '../tools/filesystem/ls'
import { createReadTool } from '../tools/filesystem/read'
import { buildMacAppsToolSet } from '../tools/mac-apps/ai-sdk-tools'
import { buildSandboxToolSet } from '../tools/sandbox/ai-sdk-tools'
import { createCompactionPrepareStep, type StepWithUsage } from './compaction'
import { CHARS_PER_TOKEN } from './compaction/text-weight'
import {
  buildComputerUseToolSet,
  CurrentPage,
  mcpComputerRunner,
} from './computer-use'
import { activeGoal, buildGoalToolSet, type GoalStep } from './goals'
import {
  buildInternalBrowserMcpSpec,
  buildMcpServerSpecs,
  createMcpClients,
} from './mcp-builder'
import { resolveMcpToolNames, withModelToolNames } from './mcp-tool-names'
import {
  getMessageNormalizationOptions,
  joinUserMessages,
  normalizeMessagesForModel,
  stripReasoningFromModelMessages,
} from './message-normalization'
import { modelStreamWatchdog } from './model-stream-watchdog'
import { buildNudgeToolSet } from './nudge-tools'
import { type BuildSystemPromptOptions, buildSystemPrompt } from './prompt'
import {
  createLanguageModel,
  serializesReasoningContent,
} from './provider-factory'
import { buildAgentReasoningConfig } from './reasoning-config'
import { leaveOutRefusedImages } from './refused-images'
import { type RetryRequest, retryRequests } from './request-retry'
import {
  fitToolsToContextWindow,
  SMALL_CONTEXT_PROMPT_EXCLUDES,
  toolRequestSize,
} from './small-context'
import { appendSteerModelMessages } from './steering'
import { markToolErrors } from './tool-errors'
import type { ResolvedAgentConfig } from './types'

export interface AiSdkAgentConfig {
  resolvedConfig: ResolvedAgentConfig
  serverPort: number
  browserToolLeaseToken: string
  browserContext?: BrowserContext
  rooId?: string
  aiSdkDevtoolsEnabled?: boolean
  outputFileAccess?: BrowserOutputFileAccess
  /** Whether a private window is open that this chat must not see. */
  hidesPrivateWindow?: () => Promise<boolean>
  /** The page the replaced agent last used; unset when it used none. */
  lastUsedPageId?: number
  /** URLs of custom MCP servers known not to connect; not tried again here. */
  skipMcpServers?: readonly string[]
  /**
   * Mid-run instructions the user typed while this turn was already running.
   * Called once per model step; returns only instructions not handed over
   * before. The AI SDK carries each step's prompt into the next step, so a
   * delivered instruction stays in place for the rest of the turn.
   */
  drainSteers?: () => string[]
  /** Waits before a request that failed is sent again; see request-retry.ts. */
  retryRequest?: RetryRequest
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function summarizeToolInput(input: unknown): Record<string, unknown> {
  if (!isRecord(input)) {
    return { inputType: typeof input }
  }
  const summary: Record<string, unknown> = {
    argKeys: Object.keys(input).sort(),
  }
  if (typeof input.server_name === 'string') {
    summary.serverName = input.server_name
  }
  if (typeof input.path === 'string') {
    summary.path = input.path
  }
  if (typeof input.page === 'number') {
    summary.page = input.page
  }
  if (typeof input.action === 'string') {
    summary.action = input.action
  }
  return summary
}

function toolResultIsError(result: unknown): boolean {
  return isRecord(result) && result.isError === true
}

function summarizeToolResultError(
  result: unknown,
): Record<string, unknown> | undefined {
  if (!isRecord(result) || !Array.isArray(result.content)) {
    return undefined
  }
  const textBlocks = result.content
    .filter(
      (item): item is { type: 'text'; text: string } =>
        typeof item === 'object' &&
        item !== null &&
        'type' in item &&
        item.type === 'text' &&
        'text' in item &&
        typeof item.text === 'string',
    )
    .map((item) => item.text)
  const text = textBlocks.join('\n')
  return {
    contentCount: result.content.length,
    textBlockCount: textBlocks.length,
    textLength: text.length,
    lineCount: text.length ? text.split('\n').length : 0,
  }
}

/** Builds filesystem tools for model-backed sessions, with scoped readback outside full workspace mode. */
/**
 * Builds the per-step hook: normalizes the carried prompt, appends any
 * instruction typed since the last step, compacts, and sets the instructions
 * for the conversation's *current* goal.
 *
 * Both the steer and the goal are read per step rather than per session. A
 * session is cached across turns, so anything frozen into it at creation
 * (a goal set later, cleared, or replaced) would otherwise be wrong for every
 * turn after the first.
 */
/** What the step hook reads from the AI SDK's prepareStep options. */
export interface AgentStepOptions {
  messages: ModelMessage[]
  steps: ReadonlyArray<StepWithUsage>
  model: LanguageModel
  runtimeContext: unknown
}

export function createAgentPrepareStep(input: {
  conversationId: string
  instructions: string
  instructionsForGoal: (goal: string) => string
  /** Told which goal each step is given, for the goal tools. */
  goalStep?: GoalStep
  prepareMessages: (messages: ModelMessage[]) => ModelMessage[]
  drainSteers?: () => string[]
  compact: (
    options: AgentStepOptions,
  ) => Promise<{ messages: ModelMessage[] }> | { messages: ModelMessage[] }
}): (
  options: AgentStepOptions,
) => Promise<{ messages: ModelMessage[]; instructions: string }> {
  let goalText: string | undefined
  let goalInstructions = input.instructions
  return async (options) => {
    const messages = joinUserMessages(
      appendSteerModelMessages(
        input.prepareMessages(options.messages),
        input.drainSteers?.() ?? [],
      ),
    )
    const result = await input.compact({ ...options, messages })
    const current = activeGoal(input.conversationId)
    if (input.goalStep) input.goalStep.goal = current
    const goal = current?.text
    if (goal !== goalText) {
      goalText = goal
      goalInstructions = goal
        ? input.instructionsForGoal(goal)
        : input.instructions
    }
    return { ...result, instructions: goalInstructions }
  }
}

export function buildAgentFilesystemToolSet(
  resolvedConfig: ResolvedAgentConfig,
  options: {
    outputFileAccess?: BrowserOutputFileAccess
    approval?: CodeApproval
  } = {},
): ToolSet {
  if (!resolvedConfig.workingDir) {
    return {
      filesystem_read: createReadTool(undefined, {
        allowedOutputPaths: options.outputFileAccess?.paths,
      }),
    }
  }
  // Auto mode keeps the agent autonomous in the browser but leaves the
  // user's disk alone: reading and search stay, writing, editing, and shell
  // (which can run anything) are withheld.
  if (resolvedConfig.accessMode === 'auto') {
    const cwd = resolvedConfig.workingDir
    return {
      filesystem_read: createReadTool(cwd),
      filesystem_grep: createGrepTool(cwd),
      filesystem_find: createFindTool(cwd),
      filesystem_ls: createLsTool(cwd),
    }
  }
  const tools = buildFilesystemToolSet(resolvedConfig.workingDir, {
    // A file the agent made may be uploaded without a question; one of the
    // user's that it only changed may not (lib/page-access).
    onFileCreated: (path) => options.outputFileAccess?.record(path),
  })
  if (resolvedConfig.accessMode !== 'manual') return tools
  const asked = Object.entries(CHANGING_TOOLS).map(([name, what]) => [
    name,
    askFirst(
      name,
      what,
      tools[name] as Tool,
      resolvedConfig,
      options.approval ?? codeApproval,
    ),
  ])
  return { ...tools, ...Object.fromEntries(asked) }
}

/** The tools that change something on the disk, and what each one does. */
const CHANGING_TOOLS = {
  filesystem_bash: 'runs a command',
  filesystem_write: 'writes a file',
  filesystem_edit: 'changes a file',
}

/** The tool with the same question as Python (code-approval.ts). */
function askFirst(
  name: string,
  what: string,
  changing: Tool,
  { conversationId, accessMode, isScheduledTask }: ResolvedAgentConfig,
  approval: CodeApproval,
): Tool {
  return {
    ...changing,
    description: `${changing.description} Roo asks the user once per task before it ${what}, so do not ask in the chat as well.`,
    execute: (args, options) =>
      approval.run(
        {
          tool: name,
          args,
          accessMode,
          attended: !isScheduledTask,
        },
        { conversationId, signal: options.abortSignal },
        async () => await changing.execute?.(args, options),
      ),
  } as Tool
}

/** What the chat service and the shortening tell each other about a turn. */
interface TurnState {
  messages: number
  rooNotes: ReadonlySet<string>
  sentTokens: number
}

/** Shared, because a chat may get a new agent while such a call goes on. */
const customAppCalls = new SlowAppCalls()

export class AiSdkAgent {
  private constructor(
    private _agent: ToolLoopAgent,
    private _messages: UIMessage[],
    private _mcpClients: Array<{ close(): Promise<void> }>,
    private conversationId: string,
    private _toolNames: Set<string>,
    private currentPage: CurrentPage,
    /** URLs of the custom MCP servers this agent has no tools of. */
    readonly missingMcpServers: readonly string[],
    private turn: TurnState,
    /** Whether a connected custom app now offers a different tool list. */
    private _customToolsChanged?: (signal?: AbortSignal) => Promise<boolean>,
  ) {}

  /** How many user messages at the end of the chat the next turn works on. */
  set turnMessages(count: number) {
    this.turn.messages = count
  }

  /** The user messages of the chat that Roo wrote itself, to go on. */
  set rooNotes(texts: ReadonlySet<string>) {
    this.turn.rooNotes = texts
  }

  /** About how many tokens the last request took; 0 before the first one. */
  get sentTokens(): number {
    return this.turn.sentTokens
  }

  /** Tool names registered on this agent — used to sanitize messages during session rebuilds. */
  get toolNames(): Set<string> {
    return this._toolNames
  }

  /** Whether a connected custom app now offers a different tool list. */
  async customMcpToolsChanged(signal?: AbortSignal): Promise<boolean> {
    if (!this._customToolsChanged) return false
    return await this._customToolsChanged(signal).catch(() => false)
  }

  /** The page the agent last used, for the agent that replaces this one. */
  get lastUsedPageId(): number | undefined {
    return this.currentPage.lastUsed
  }

  static async create(config: AiSdkAgentConfig): Promise<AiSdkAgent> {
    const contextWindow =
      config.resolvedConfig.contextWindowSize ??
      AGENT_LIMITS.DEFAULT_CONTEXT_WINDOW

    const { model: rawModel } = await createLanguageModel(config.resolvedConfig)
    const isV4Model =
      typeof rawModel === 'object' &&
      rawModel !== null &&
      'specificationVersion' in rawModel &&
      rawModel.specificationVersion === 'v4'

    let model = rawModel
    if (isV4Model) {
      // A model request that goes silent is re-sent or ended as a transient
      // error the turn chain retries, instead of holding the run forever.
      model = wrapLanguageModel({
        model: rawModel as LanguageModelV4,
        middleware: [
          leaveOutRefusedImages(),
          ...(config.retryRequest ? [retryRequests(config.retryRequest)] : []),
          modelStreamWatchdog(),
        ],
      })
    }
    if (isV4Model && config.aiSdkDevtoolsEnabled) {
      model = wrapLanguageModel({
        model: model as LanguageModelV4,
        middleware: devToolsMiddleware() as LanguageModelV4Middleware,
      })
      logger.info('AI SDK DevTools middleware enabled', {
        conversationId: config.resolvedConfig.conversationId,
        provider: config.resolvedConfig.provider,
        model: config.resolvedConfig.model,
      })
    }

    const outputFileAccess =
      config.outputFileAccess ?? createBrowserOutputFileAccess()

    const connectedMcpClients: Array<{ close(): Promise<void> }> = []
    let clientsTransferred = false
    try {
      // Browser tools and managed connectors use the same required loopback
      // MCP path as ACP/external clients. This keeps guards, effects and
      // generated-output grants behind one server-owned seam.
      const internalSpec = buildInternalBrowserMcpSpec({
        serverPort: config.serverPort,
        leaseToken: config.browserToolLeaseToken,
        // One mode: chat turns always get the full catalogue. The read-only
        // catalogue remains for external MCP clients that ask for it.
        readOnly: false,
      })
      const internalMcp = await createMcpClients([internalSpec])
      connectedMcpClients.push(...internalMcp.clients)
      const reservedInternalToolNames = new Set(Object.keys(internalMcp.tools))
      // The page the agent last worked on, for a provider computer tool.
      const currentPage = new CurrentPage(
        config.browserContext?.activeTab?.pageId,
        config.lastUsedPageId,
      )
      const browserTools = currentPage.track(internalMcp.tools)

      const customSpecs = await buildMcpServerSpecs({
        browserContext: config.browserContext,
        skipMcpServers: config.skipMcpServers,
      })
      const customMcp = await createMcpClients(customSpecs)
      connectedMcpClients.push(...customMcp.clients)

      const filesystemTools = buildAgentFilesystemToolSet(
        config.resolvedConfig,
        {
          outputFileAccess,
        },
      )
      const goalStep: GoalStep = {}
      const ownTools = {
        ...filesystemTools,
        // Overrides the /mcp sandbox_* tools: this set knows the access mode.
        ...buildSandboxToolSet(config.resolvedConfig),
        // Native macOS apps; Full access on macOS only, never over /mcp.
        ...buildMacAppsToolSet({
          ...config.resolvedConfig,
          hidesPrivateWindow: config.hidesPrivateWindow,
          outputFileAccess,
        }),
        // Overrides the /mcp compute tools: this set knows the access mode.
        ...buildComputeToolSet(config.resolvedConfig),
        ...buildNudgeToolSet(config.resolvedConfig.accessMode),
        ...buildGoalToolSet(
          config.resolvedConfig.conversationId,
          goalStep,
          config.resolvedConfig.accessMode,
        ),
        // Models trained on computer use get their provider's tool in place
        // of the generic `computer`; it still runs through /mcp.
        ...buildComputerUseToolSet({
          provider: config.resolvedConfig.provider,
          model: config.resolvedConfig.model,
          run: mcpComputerRunner(browserTools.computer),
          currentPage,
        }),
      }

      const resolvedExternal = resolveMcpToolNames(customMcp.toolsByServer, [
        ...reservedInternalToolNames,
        ...Object.keys(ownTools),
      ])

      // Custom MCP servers remain outside BrowserMcpModule, so their tool-call
      // logging stays at this adapter boundary. Managed connectors arrive
      // through the internal MCP client and are already logged server-side.
      const externalMcpTools: ToolSet = {}
      for (const [name, t] of Object.entries(resolvedExternal.tools)) {
        const originalExecute = t.execute
        externalMcpTools[name] = {
          ...t,
          execute: originalExecute
            ? async (
                ...args: Parameters<NonNullable<typeof originalExecute>>
              ) => {
                const startTime = performance.now()
                const logBase = {
                  toolName: name,
                  source: 'chat',
                  conversationId: config.resolvedConfig.conversationId,
                  provider: config.resolvedConfig.provider,
                }
                logger.debug('External MCP chat tool started', {
                  ...logBase,
                  args: summarizeToolInput(args[0]),
                })
                try {
                  const [input, options] = args
                  const result = await customAppCalls.run({
                    caller: config.resolvedConfig.conversationId,
                    tool: name,
                    args: (input ?? {}) as Record<string, unknown>,
                    start: async (abortSignal) =>
                      (await originalExecute(input, {
                        ...options,
                        abortSignal,
                      })) as { content?: unknown },
                    signal: options?.abortSignal,
                    stop: options?.abortSignal,
                  })
                  const durationMs = Math.round(performance.now() - startTime)
                  const isError = toolResultIsError(result)
                  logger.debug('External MCP chat tool completed', {
                    ...logBase,
                    durationMs,
                    isError,
                  })
                  if (isError) {
                    logger.info('External MCP chat tool returned error', {
                      ...logBase,
                      durationMs,
                      errorSummary: summarizeToolResultError(result),
                    })
                  }
                  return result
                } catch (error) {
                  const errorText =
                    error instanceof Error ? error.message : String(error)
                  const durationMs = Math.round(performance.now() - startTime)
                  logger.info('External MCP chat tool threw', {
                    ...logBase,
                    durationMs,
                    error: errorText,
                  })
                  throw error
                }
              }
            : undefined,
        }
      }

      const tools: ToolSet = {
        ...browserTools,
        ...withModelToolNames(externalMcpTools, [
          ...reservedInternalToolNames,
          ...Object.keys(ownTools),
        ]),
        ...ownTools,
      }

      if (config.resolvedConfig.isScheduledTask) {
        delete tools.suggest_schedule
        delete tools.suggest_app_connection
      }

      // Build system prompt with optional section exclusions
      const excludeSections: string[] = []
      if (config.resolvedConfig.isScheduledTask) {
        excludeSections.push('nudges')
      }
      const promptOptions: BuildSystemPromptOptions = {
        userSystemPrompt: config.resolvedConfig.userSystemPrompt,
        exclude: excludeSections,
        isScheduledTask: config.resolvedConfig.isScheduledTask,
        scheduledTaskPageId: config.browserContext?.activeTab?.pageId,
        workspaceDir: config.resolvedConfig.workingDir,
        workspaceReadOnly: !('filesystem_write' in filesystemTools),
        accessMode: config.resolvedConfig.accessMode,
        connectedApps: config.browserContext?.enabledMcpServers,
        declinedApps: config.resolvedConfig.declinedApps,
        origin: config.resolvedConfig.origin,
        generatedOutputReadAvailable: 'filesystem_read' in filesystemTools,
      }

      // A small window (a local model at 8K) cannot hold the full catalogue:
      // the server would silently cut the start of the prompt. It gets the
      // core browser tools that fit, with clipped output.
      const fitted = await fitToolsToContextWindow(
        tools,
        contextWindow,
        buildSystemPrompt(promptOptions).length,
      )
      const agentTools = markToolErrors(fitted.tools)
      if (fitted.dropped.length > 0) {
        logger.info('Fitted tools to a small context window', {
          conversationId: config.resolvedConfig.conversationId,
          contextWindow,
          kept: fitted.kept,
          droppedCount: fitted.dropped.length,
        })
      }
      if (fitted.fitted) {
        excludeSections.push(...SMALL_CONTEXT_PROMPT_EXCLUDES)
        promptOptions.smallModel = true
      }

      // The goal is not part of these cached instructions: the session outlives
      // a goal being set, replaced, paused, or finished. prepareStep adds the
      // current one to every step instead.
      const instructions = buildSystemPrompt(promptOptions)

      // Configure compaction for context window management
      // A fitted request is budgeted from what is really sent: the system
      // prompt and the fitted tool schemas take most of an 8K window.
      const turn: TurnState = {
        messages: 1,
        rooNotes: new Set(),
        sentTokens: 0,
      }
      const compactionPrepareStep = createCompactionPrepareStep({
        contextWindow,
        turnMessages: () => turn.messages,
        isRooNote: (text) => turn.rooNotes.has(text),
        onSend: (tokens) => {
          turn.sentTokens = tokens
        },
        ...(fitted.fitted
          ? {
              overheadTokens: Math.ceil(
                (instructions.length + (await toolRequestSize(agentTools))) /
                  CHARS_PER_TOKEN,
              ),
            }
          : { fullRequestTokens: fitted.fullRequestTokens }),
      })
      const normalizationOptions = getMessageNormalizationOptions(
        config.resolvedConfig,
      )
      const stripReplayedReasoning = serializesReasoningContent(
        config.resolvedConfig.provider,
      )
      const prepareStep = createAgentPrepareStep({
        conversationId: config.resolvedConfig.conversationId,
        instructions,
        instructionsForGoal: (goal) =>
          buildSystemPrompt({ ...promptOptions, goal }),
        goalStep,
        prepareMessages: (messages) => {
          const normalized = normalizeMessagesForModel(
            messages,
            normalizationOptions,
          )
          return stripReplayedReasoning
            ? stripReasoningFromModelMessages(normalized)
            : normalized
        },
        drainSteers: config.drainSteers,
        compact: (options) => compactionPrepareStep(options),
      })

      const agentSettings: ConstructorParameters<typeof ToolLoopAgent>[0] = {
        model,
        instructions,
        tools: agentTools,
        ...(config.resolvedConfig.temperature !== undefined && {
          temperature: config.resolvedConfig.temperature,
        }),
        // No step cap. The loop ends when the model stops calling tools, or
        // when a goal tool ends it; never because a counter ran out.
        stopWhen: [isLoopFinished()],
        prepareStep,
        // The SDK's own retries are over in seconds and say nothing.
        ...(isV4Model && config.retryRequest && { maxRetries: 0 }),
        ...buildAgentReasoningConfig(config.resolvedConfig),
      }
      // ToolLoopAgent passes its other settings through to streamText, which
      // accepts onError. Without it the AI SDK dumps the full provider error
      // (response body included) with console.error; the chat stream's onError
      // logs a redacted version and sends the classified error to the panel.
      Object.assign(agentSettings, { onError: () => undefined })
      const agent = new ToolLoopAgent(agentSettings)

      logger.info('Agent session created (v2)', {
        conversationId: config.resolvedConfig.conversationId,
        provider: config.resolvedConfig.provider,
        model: config.resolvedConfig.model,
        toolCount: Object.keys(agentTools).length,
      })

      const result = new AiSdkAgent(
        agent,
        [],
        connectedMcpClients,
        config.resolvedConfig.conversationId,
        new Set(Object.keys(agentTools)),
        currentPage,
        [...(config.skipMcpServers ?? []), ...customMcp.unavailable],
        turn,
        customMcp.customToolsChanged,
      )
      clientsTransferred = true
      return result
    } finally {
      // Before the AiSdkAgent is returned, this factory owns every connected
      // transport. Close them if prompt/tool construction fails midway.
      if (!clientsTransferred) {
        await Promise.allSettled(
          connectedMcpClients.map((client) => client.close()),
        )
      }
    }
  }

  get toolLoopAgent(): ToolLoopAgent {
    return this._agent
  }

  get messages(): UIMessage[] {
    return this._messages
  }

  set messages(msgs: UIMessage[]) {
    this._messages = msgs
  }

  appendUserMessage(content: string, files: UIMessage['parts'] = []): void {
    this._messages.push({
      id: crypto.randomUUID(),
      role: 'user',
      parts: [{ type: 'text', text: content }, ...files],
    })
  }

  async dispose(): Promise<void> {
    await Promise.allSettled(this._mcpClients.map((client) => client.close()))
    logger.info('Agent disposed', { conversationId: this.conversationId })
  }
}

export { formatUserMessage } from './format-message'
