import type { UIMessage } from 'ai'
import type { ServerConversation } from '../conversations/conversations.hooks'
import type {
  ChatTargetRef,
  SidepanelChatTarget,
} from './sidepanel-chat-targets'

export interface RestoredServerConversation {
  id: string
  messages: UIMessage[]
  targetType?: ServerConversation['targetType']
  agentId?: string
  providerId?: string
  modelId?: string
  accessMode?: ServerConversation['accessMode']
}

interface RestoreServerConversationOptions {
  conversationId: string
  fetchConversation: (
    conversationId: string,
  ) => Promise<RestoredServerConversation | null>
  isCancelled: () => boolean
  onRestore: (conversation: RestoredServerConversation) => void | Promise<void>
  onMissing?: (stillWanted: () => boolean) => void | Promise<void>
  onError: (error: unknown) => void
  onSettled: () => void
  /** How long to wait for a server that is not up yet. */
  startupWait?: { totalMs: number; everyMs: number }
}

/** Tabs restored at startup load before Roo's local server listens. */
const STARTUP_WAIT = { totalMs: 20_000, everyMs: 500 }

/**
 * Fetches once the server can be reached. `fetch` throws a TypeError when
 * nothing is listening; any answer, an error included, is final.
 */
async function fetchOnceServerIsUp<T>(
  fetchOnce: () => Promise<T>,
  isCancelled: () => boolean,
  { totalMs, everyMs }: { totalMs: number; everyMs: number },
): Promise<T> {
  const giveUpAt = Date.now() + totalMs
  for (;;) {
    try {
      return await fetchOnce()
    } catch (error) {
      if (!(error instanceof TypeError)) throw error
      if (isCancelled() || Date.now() >= giveUpAt) throw error
      await new Promise((resolve) => setTimeout(resolve, everyMs))
      if (isCancelled()) throw error
    }
  }
}

/**
 * Restore a conversation from the local server. Unlike the old
 * extension-storage read this hits the network, so it guards two failure modes:
 * a conversation switch mid-flight must not apply a stale response
 * (`isCancelled`), and any failure must still settle the UI (`finally`) so it
 * never strands in the restoring state with the query param unresolved.
 */
export async function restoreServerConversation({
  conversationId,
  fetchConversation,
  isCancelled,
  onRestore,
  onMissing,
  onError,
  onSettled,
  startupWait = STARTUP_WAIT,
}: RestoreServerConversationOptions): Promise<void> {
  try {
    const conversation = await fetchOnceServerIsUp(
      () => fetchConversation(conversationId),
      isCancelled,
      startupWait,
    )
    if (isCancelled()) return
    if (conversation) await onRestore(conversation)
    else await onMissing?.(() => !isCancelled())
  } catch (error) {
    if (isCancelled()) return
    onError(error)
  } finally {
    if (!isCancelled()) onSettled()
  }
}

/**
 * ACP history resumes on its exact agent, or on another Claude Code or Codex
 * agent when that one was deleted. `custom` is any other program, not a kind
 * of its own, so nothing takes over there. Native chats resume on their pinned
 * provider.
 */
export function resolveRestoredChatTarget(
  conversation: RestoredServerConversation,
  targets: SidepanelChatTarget[],
  selected: SidepanelChatTarget | undefined,
): SidepanelChatTarget | undefined {
  if (conversation.targetType && conversation.targetType !== 'browseros') {
    const exact = targets.find(
      (target) =>
        target.kind === 'acp' &&
        target.agentId === conversation.agentId &&
        target.agentType === conversation.targetType,
    )
    if (exact) return exact
    if (conversation.targetType === 'custom') return undefined
    const isSameKind = (target: SidepanelChatTarget) =>
      target.kind === 'acp' && target.agentType === conversation.targetType
    return selected && isSameKind(selected)
      ? selected
      : targets.find(isSameKind)
  }
  const pinned = conversation.providerId
    ? targets.find(
        (target) =>
          target.kind === 'llm' && target.id === conversation.providerId,
      )
    : undefined
  if (pinned) return pinned
  return selected?.kind === 'llm'
    ? selected
    : targets.find((target) => target.kind === 'llm')
}

/**
 * Who a conversation belongs to, whether or not it still exists. A native chat
 * that never recorded its provider belongs to the one it resumes on.
 */
export function conversationOwner(
  conversation: RestoredServerConversation,
  resumesOn: SidepanelChatTarget | undefined,
): ChatTargetRef | undefined {
  if (conversation.targetType && conversation.targetType !== 'browseros') {
    return { kind: 'acp', id: conversation.agentId ?? '' }
  }
  if (conversation.providerId) {
    return { kind: 'llm', id: conversation.providerId }
  }
  return resumesOn
}
