import type { Provider } from '../../components/chat/chatComponentTypes'
import type { LlmProviderConfig } from '../../lib/llm-providers/types'
import {
  buildChatRequestBody,
  type ChatRequestAttachment,
} from '../../lib/messaging/server/buildChatRequestBody'
import {
  type SidepanelChatTarget,
  toLlmProviderConfig,
} from './sidepanel-chat-targets'

export type LlmChatRequestBodyInput = Parameters<typeof buildChatRequestBody>[0]

export type CommonSidepanelRequestInput = Omit<
  LlmChatRequestBodyInput,
  'provider' | 'message' | 'isScheduledTask'
>

export interface BuildSidepanelPreparedSendMessagesRequestInput
  extends CommonSidepanelRequestInput {
  agentServerUrl: string
  target: SidepanelChatTarget | undefined
  /**
   * Used when the target does not carry its own config. Undefined when nothing
   * is connected, which sends no provider id at all and lets the server answer
   * that none is selected.
   */
  fallbackProvider: LlmProviderConfig | undefined
  message?: string
  attachments?: ChatRequestAttachment[]
  /**
   * A model chosen for this conversation, overriding the agent's saved default.
   * Undefined means the agent runs with whatever it is configured with.
   */
  acpModelIdOverride?: string
}

export interface PrepareSidepanelSendMessagesRequestInput
  extends Omit<
    BuildSidepanelPreparedSendMessagesRequestInput,
    'agentServerUrl'
  > {
  resolveAgentServerUrl: () => Promise<string>
}

export async function prepareSidepanelSendMessagesRequest({
  resolveAgentServerUrl,
  ...input
}: PrepareSidepanelSendMessagesRequestInput) {
  const agentServerUrl = await resolveAgentServerUrl()
  return buildSidepanelPreparedSendMessagesRequest({
    agentServerUrl,
    ...input,
  })
}

export function buildSidepanelPreparedSendMessagesRequest({
  agentServerUrl,
  target,
  fallbackProvider,
  message,
  acpModelIdOverride,
  ...common
}: BuildSidepanelPreparedSendMessagesRequestInput) {
  if (target?.kind === 'acp') {
    return {
      api: `${agentServerUrl}/chat`,
      body: {
        target: { type: target.agentType, agentId: target.agentId },
        conversationId: common.conversationId,
        message: message ?? '',
        accessMode: common.accessMode,
        memoryEnabled: common.memoryEnabled,
        // An explicit per-conversation choice wins. Otherwise 'default' means
        // "whatever the agent is saved with"; sending it as a literal model id
        // would ask the CLI for a model that does not exist.
        modelId:
          acpModelIdOverride ??
          (target.modelId === 'default' ? undefined : target.modelId),
        browserContext: common.browserContext,
        userSystemPrompt: common.userSystemPrompt,
        userWorkingDir: common.userWorkingDir,
        supportsImages: common.supportsImages,
        previousConversation: common.previousConversation,
        // False in incognito: absent would mean "save this chat".
        persist: common.persist,
        retry: common.retry,
        messageId: common.messageId,
        declinedApps: common.declinedApps,
        selectedText: common.selectedText,
        ...(common.selectedTextTruncated !== undefined
          ? { selectedTextTruncated: common.selectedTextTruncated }
          : {}),
        ...(common.selectedTextTotalLength !== undefined
          ? { selectedTextTotalLength: common.selectedTextTotalLength }
          : {}),
        selectedTextSource: common.selectedTextSource,
        attachments: common.attachments?.length
          ? common.attachments
          : undefined,
      },
    }
  }

  const provider = toLlmProviderConfig(target) ?? fallbackProvider
  return {
    api: `${agentServerUrl}/chat`,
    body: buildChatRequestBody({
      ...common,
      provider,
      message,
    }),
  }
}

export function toProviderOption(target: SidepanelChatTarget): Provider {
  return {
    id: target.id,
    name: target.name,
    type: target.type,
    kind: target.kind,
    agentId: target.kind === 'acp' ? target.agentId : undefined,
    adapterName: target.kind === 'acp' ? target.adapterName : undefined,
    brandKey: target.kind === 'acp' ? target.brandKey : undefined,
    modelLabel: target.kind === 'acp' ? target.modelLabel : undefined,
  }
}

export interface BuildSidepanelWarmRequestInput {
  agentServerUrl: string
  conversationId: string
  target: SidepanelChatTarget
  accessMode: CommonSidepanelRequestInput['accessMode']
  browserContext: CommonSidepanelRequestInput['browserContext']
  /** False in incognito, as in the send: the agent's session is not saved. */
  persist: boolean
  acpModelIdOverride?: string
}

/**
 * The pre-warm call for a fresh conversation. It sends the same target, access
 * mode and browser context a send would, so the server can start the agent process under
 * a policy the first turn will accept and reuse.
 */
export function buildSidepanelWarmRequest({
  agentServerUrl,
  conversationId,
  target,
  accessMode,
  browserContext,
  persist,
  acpModelIdOverride,
}: BuildSidepanelWarmRequestInput) {
  if (target.kind !== 'acp') return null
  return {
    api: `${agentServerUrl}/chat/${conversationId}/warm`,
    body: {
      target: { type: target.agentType, agentId: target.agentId },
      accessMode,
      browserContext,
      persist,
      modelId:
        acpModelIdOverride ??
        (target.modelId === 'default' ? undefined : target.modelId),
    },
  }
}
