import type { PageSnapshot } from '@roo/shared/schemas/browser-context'
import { getModelsDevModels } from '@/lib/llm-providers/models-dev'
import type { LlmProviderConfig } from '@/lib/llm-providers/types'
import type { ChatAccessMode } from '@/modules/chat/chat-types'

/**
 * Resolves whether the selected model supports reasoning from the models.dev
 * catalog. Unknown/custom models stay unknown: the server still attempts
 * reasoning for them, but never forces it on a model that may refuse it.
 */
function resolvesSupportsReasoning(
  provider: LlmProviderConfig,
): boolean | undefined {
  const model = getModelsDevModels(provider.type).find(
    (m) => m.id === provider.modelId,
  )
  return model?.supportsReasoning
}

/** The reply length the catalogue gives this model, when it knows it. */
function resolvesMaxOutput(provider: LlmProviderConfig): number | undefined {
  const model = getModelsDevModels(provider.type).find(
    (m) => m.id === provider.modelId,
  )
  return model?.maxOutput
}

export interface ChatHistoryEntry {
  role: 'user' | 'assistant'
  content: string
  id?: string
}

export interface ChatRequestBrowserContext {
  windowId?: number
  activeTab?: {
    id?: number
    url?: string
    title?: string
    page?: PageSnapshot
  }
  selectedTabs?: {
    id?: number
    url?: string
    title?: string
    page?: PageSnapshot
  }[]
  enabledMcpServers?: string[]
  customMcpServers?: {
    name: string
    url?: string
  }[]
}

/**
 * A file sent with a message: a data URL (or raw base64) plus its name. The
 * server reads it into the prompt (apps/server/src/agent/attachments.ts).
 */
export interface ChatRequestAttachment {
  mediaType: string
  data: string
  name?: string
}

export interface ChatRequestBodyParams {
  conversationId: string
  /**
   * The provider config, when the caller already holds it. Only the id is sent;
   * the rest is used to describe what the chosen model can do, which comes from
   * a catalogue the extension bundles.
   *
   * Callers that hold nothing but an id, such as the scheduled runner, pass
   * `providerId` instead and let the server resolve the rest.
   */
  provider?: LlmProviderConfig
  providerId?: string
  message?: string
  /** Autonomy for this turn; the server enforces it. */
  accessMode?: ChatAccessMode
  /** Per-conversation memory switch. Absent means on. */
  memoryEnabled?: boolean
  browserContext?: ChatRequestBrowserContext
  userSystemPrompt?: string
  userWorkingDir?: string
  supportsImages?: boolean
  previousConversation?: ChatHistoryEntry[] | string
  /** Whether the conversation is written to the local database. */
  persist?: boolean
  /** The last message again, after its turn failed (Try again). */
  retry?: boolean
  /** The id the panel shows the message under. The server keeps it. */
  messageId?: string
  declinedApps?: string[]
  selectedText?: string
  selectedTextTruncated?: boolean
  selectedTextTotalLength?: number
  selectedTextSource?: {
    url: string
    title: string
  }
  isScheduledTask?: boolean
  attachments?: ChatRequestAttachment[]
}

export const buildChatRequestBody = ({
  conversationId,
  provider,
  providerId,
  message = '',
  accessMode,
  memoryEnabled,
  browserContext,
  userSystemPrompt,
  userWorkingDir,
  supportsImages,
  previousConversation,
  persist,
  retry,
  messageId,
  declinedApps,
  selectedText,
  selectedTextTruncated,
  selectedTextTotalLength,
  selectedTextSource,
  isScheduledTask,
  attachments,
}: ChatRequestBodyParams) => ({
  // The provider is named, not described. The server holds the list and which
  // one is selected, so it resolves the model, endpoint and credentials from
  // the id. Those used to travel on every message, which meant the api key and
  // the aws secret crossed the wire each time the user pressed send.
  target: {
    type: 'browseros' as const,
    // Absent when the caller has neither, which tells the server to use the
    // selected provider.
    providerId: provider?.id ?? providerId,
  },
  message,
  conversationId,
  accessMode,
  memoryEnabled,
  browserContext,
  userSystemPrompt,
  userWorkingDir,
  // Sent because the caller can override what the provider says, and because
  // the reasoning answer comes from a model catalogue the extension bundles.
  supportsImages: supportsImages ?? provider?.supportsImages,
  supportsReasoning: provider ? resolvesSupportsReasoning(provider) : undefined,
  ...(provider && resolvesMaxOutput(provider) !== undefined
    ? { maxOutputTokens: resolvesMaxOutput(provider) }
    : {}),
  previousConversation,
  persist,
  retry,
  messageId,
  declinedApps: declinedApps?.length ? declinedApps : undefined,
  selectedText,
  ...(selectedTextTruncated !== undefined ? { selectedTextTruncated } : {}),
  ...(selectedTextTotalLength !== undefined ? { selectedTextTotalLength } : {}),
  selectedTextSource,
  isScheduledTask,
  attachments: attachments?.length ? attachments : undefined,
})
