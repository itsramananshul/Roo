import type { BrowserOutputFileAccess } from '@roo/browser-mcp/output-file'
import type { BrowserContext } from '@roo/shared/schemas/browser-context'
import type { UIMessage } from 'ai'
import type { BrowserToolLease } from '../api/services/mcp/browser-mcp-module'
import { logger } from '../lib/logger'
import type { AiSdkAgent } from './ai-sdk-agent'
import type { McpServerRetry } from './mcp-server-retry'
import type { ResolvedAgentConfig } from './types'

/** The settings `AiSdkAgent.create` fixes into the model client. */
export type SessionModelConfig = Pick<
  ResolvedAgentConfig,
  | 'provider'
  | 'model'
  | 'apiKey'
  | 'baseUrl'
  | 'temperature'
  | 'headers'
  | 'upstreamProvider'
  | 'resourceName'
  | 'region'
  | 'accessKeyId'
  | 'secretAccessKey'
  | 'sessionToken'
  | 'accountId'
  | 'reasoningEffort'
  | 'reasoningSummary'
  | 'contextWindowSize'
  | 'maxOutputTokens'
  | 'supportsImages'
  | 'supportsReasoning'
>

/** The parts of a turn's config that are fixed into its model client. */
export function sessionModelConfig(
  config: ResolvedAgentConfig,
): SessionModelConfig {
  return {
    provider: config.provider,
    model: config.model,
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    temperature: config.temperature,
    headers: config.headers,
    upstreamProvider: config.upstreamProvider,
    resourceName: config.resourceName,
    region: config.region,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    sessionToken: config.sessionToken,
    accountId: config.accountId,
    reasoningEffort: config.reasoningEffort,
    reasoningSummary: config.reasoningSummary,
    contextWindowSize: config.contextWindowSize,
    maxOutputTokens: config.maxOutputTokens,
    supportsImages: config.supportsImages,
    supportsReasoning: config.supportsReasoning,
  }
}

/** The prompt inputs fixed into an agent when its instructions are built. */
export interface SessionPromptConfig {
  origin: 'sidepanel' | 'newtab'
  userSystemPrompt: string
  declinedApps: string[]
}

export function sessionPromptConfig(
  config: Pick<
    ResolvedAgentConfig,
    'origin' | 'userSystemPrompt' | 'declinedApps'
  >,
): SessionPromptConfig {
  return {
    origin: config.origin === 'newtab' ? 'newtab' : 'sidepanel',
    userSystemPrompt: config.userSystemPrompt ?? '',
    declinedApps: [...(config.declinedApps ?? [])],
  }
}

export interface AgentSession {
  agent: AiSdkAgent
  /** Revoked with the session so the token cannot open another MCP transport. */
  browserToolLease: BrowserToolLease
  scheduledPageId?: number
  /** Latest resolved browser context used by the conversation's tool lease. */
  browserContext?: BrowserContext
  /** MCP server names used when the session was created, for change detection. */
  mcpServerKey?: string
  /** Looks for the custom MCP servers this chat is missing. */
  mcpServerRetry?: McpServerRetry
  /** Workspace directory when the session was created, for change detection. */
  workingDir?: string
  /**
   * Autonomy the cached agent was built with. A change has to rebuild the
   * session: the toolset and system prompt are fixed at creation. Required so
   * the compiler enforces the stamp at every construction site; an unstamped
   * session would fake a change and rebuild for nothing.
   */
  accessMode: 'auto' | 'manual' | 'full'
  /**
   * Model connection the agent was built with. The model client is fixed at
   * creation, so a replaced key, renewed sign-in or edited model needs a
   * rebuild. Holds credentials: compare it, never log it.
   */
  modelConfig: SessionModelConfig
  /**
   * Origin, personal instructions and declined apps the system prompt was
   * built with. They are fixed into the instructions, so a change needs a
   * rebuild or the open chat keeps its first prompt.
   */
  promptConfig: SessionPromptConfig
  /**
   * Replies written over the current model connection. Any other reply is
   * replayed without that connection's ids (see plainEarlierReplies).
   */
  ownReplies?: WeakSet<UIMessage>
  /** Browser-generated output paths returned during this conversation. */
  outputFileAccess?: BrowserOutputFileAccess
  /**
   * Instructions the user typed during the live turn, in arrival order. They
   * reach the model at its next step and are merged back into durable history
   * when the turn finishes, so a steer survives the run it interrupted.
   */
  steered?: { id: string; text: string }[]
}

export class SessionStore {
  private sessions = new Map<string, AgentSession>()

  get(conversationId: string): AgentSession | undefined {
    return this.sessions.get(conversationId)
  }

  set(conversationId: string, session: AgentSession): void {
    this.sessions.set(conversationId, session)
    logger.info('Session added to store', {
      conversationId,
      totalSessions: this.sessions.size,
    })
  }

  has(conversationId: string): boolean {
    return this.sessions.has(conversationId)
  }

  remove(conversationId: string): boolean {
    const existed = this.sessions.delete(conversationId)
    if (existed) {
      logger.info('Session removed from store (without dispose)', {
        conversationId,
        remainingSessions: this.sessions.size,
      })
    }
    return existed
  }

  async delete(conversationId: string): Promise<boolean> {
    const session = this.sessions.get(conversationId)
    if (!session) return false

    // Revoke and detach before asynchronous client cleanup so a slow MCP close
    // cannot leave an otherwise-deleted capability usable.
    session.browserToolLease.revoke()
    this.sessions.delete(conversationId)
    await session.agent.dispose()
    logger.info('Session deleted', {
      conversationId,
      remainingSessions: this.sessions.size,
    })
    return true
  }

  count(): number {
    return this.sessions.size
  }
}
