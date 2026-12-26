import type { FileUIPart, UIMessage } from 'ai'
import type { ChatAction } from '@/lib/chat-actions/types'
import { resolveAgentServerUrl } from '@/modules/browser/agent-server-url.helpers'
import { partsOf } from './message-parts'

/**
 * Branching conversations from the panel.
 *
 * A branch is a new server conversation holding a prefix of the current one
 * (`POST /conversations/:id/fork`). The panel then opens it in the same tab.
 * Edit-and-resend and Replay are the same move with `before`: the branch stops
 * just ahead of a user message, and that message is sent again there, so the
 * original conversation is never rewritten.
 *
 * Opening a conversation remounts or re-restores the chat session, so the
 * follow-up work (send this text, scroll to that message) cannot live in the
 * session that started it. It is parked here, keyed by conversation id, and
 * claimed by whichever session finishes restoring that conversation.
 */

export type ForkMode = 'through' | 'before'

export interface ForkAnchorHint {
  role: 'user' | 'assistant'
  /** The normalized text, or its first FORK_HINT_PREFIX_CHARS when longer. */
  text: string
  occurrence: number
  /** Full normalized length; present only when `text` is a prefix. */
  length?: number
}

/**
 * A hint carries at most this much of the message. The server matches a
 * prefix plus the full length, so a very long message can still be branched
 * without sending (or hitting the server's cap on) all of it.
 */
export const FORK_HINT_PREFIX_CHARS = 2_000

export interface ConversationLineage {
  id: string
  forkedFromConversationId?: string
  forkedFromMessageId?: string
  /** The source's opening request, for the "Branched from …" label. */
  lastUserMessage?: string
}

export class ForkUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ForkUnavailableError'
  }
}

/**
 * The text of a message as the user wrote it: newlines, indentation and code
 * blocks intact. Use this for anything the user reads or that is sent again
 * (edit draft, Replay, Copy).
 */
export function messageRawText(message: Pick<UIMessage, 'parts'>): string {
  return partsOf(message)
    .map((part) => (part.type === 'text' ? part.text : ''))
    .filter(Boolean)
    .join('\n')
}

/**
 * The visible text of a message, joined and whitespace-collapsed the way the
 * server extracts it. Only for matching (fork hints, search), never for text
 * that is shown, copied or sent.
 */
export function messagePlainText(message: Pick<UIMessage, 'parts'>): string {
  return partsOf(message)
    .map((part) => (part.type === 'text' ? part.text : ''))
    .filter(Boolean)
    .join('\n')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Lets the server re-find a message the panel knows by a client id. During a
 * live session the server stored the turn under its own ids, so the anchor is
 * matched by role, exact text (a bounded prefix plus the full length for a
 * long message), and position among that role's messages. The fork route and
 * "Save as playbook" both resolve it the same way.
 */
export function buildForkHint(
  messages: readonly UIMessage[],
  message: UIMessage,
): ForkAnchorHint | undefined {
  if (message.role !== 'user' && message.role !== 'assistant') return undefined
  const sameRole = messages.filter(
    (candidate) => candidate.role === message.role,
  )
  const occurrence = sameRole.findIndex(
    (candidate) => candidate.id === message.id,
  )
  const text = messagePlainText(message)
  if (occurrence < 0 || !text) return undefined
  if (text.length <= FORK_HINT_PREFIX_CHARS) {
    return { role: message.role, text, occurrence }
  }
  return {
    role: message.role,
    text: text.slice(0, FORK_HINT_PREFIX_CHARS),
    occurrence,
    length: text.length,
  }
}

/** The attachments a user message carried, to resend with it. */
export function messageFiles(message: UIMessage): FileUIPart[] {
  return partsOf(message).filter(
    (part): part is FileUIPart => part.type === 'file',
  )
}

export async function forkConversation(input: {
  conversationId: string
  messageId: string
  mode: ForkMode
  hint?: ForkAnchorHint
}): Promise<{ id: string }> {
  const base = await resolveAgentServerUrl()
  const response = await fetch(
    `${base}/conversations/${encodeURIComponent(input.conversationId)}/fork`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messageId: input.messageId,
        mode: input.mode,
        ...(input.hint && { hint: input.hint }),
      }),
    },
  )
  if (response.status === 404) {
    // The conversation is saved when a turn completes, so a turn still in
    // flight (or an incognito chat, which is never saved) cannot be branched.
    throw new ForkUnavailableError(
      'This conversation isn’t saved yet. Try again once the current turn finishes.',
    )
  }
  if (!response.ok) {
    throw new Error(`Failed to branch conversation (${response.status})`)
  }
  const data = (await response.json()) as { conversation: { id: string } }
  return { id: data.conversation.id }
}

export interface BranchOrigin {
  sourceId: string
  forkedFromMessageId?: string
  /** The source's last request, for the "Branched from …" label. */
  sourceTitle?: string
}

/**
 * Where a conversation was branched from, read from list summaries; null for
 * an ordinary or unsaved conversation, or when the source has been deleted.
 */
export function branchOriginFromSummaries(
  summaries: readonly ConversationLineage[],
  conversationId: string,
): BranchOrigin | null {
  const current = summaries.find((each) => each.id === conversationId)
  const sourceId = current?.forkedFromConversationId
  if (!sourceId) return null
  const source = summaries.find((each) => each.id === sourceId)
  if (!source) return null
  return {
    sourceId,
    forkedFromMessageId: current.forkedFromMessageId,
    sourceTitle: source.lastUserMessage,
  }
}

/**
 * The "Branched from" link's data in one request for metadata only (the
 * conversation list), instead of downloading the full stored messages of both
 * this conversation and its source.
 */
export async function fetchBranchOrigin(
  conversationId: string,
): Promise<BranchOrigin | null> {
  const base = await resolveAgentServerUrl()
  const response = await fetch(`${base}/conversations`, { cache: 'no-store' })
  if (!response.ok) {
    throw new Error(`Failed to load conversations (${response.status})`)
  }
  const data = (await response.json()) as {
    conversations: ConversationLineage[]
  }
  return branchOriginFromSummaries(data.conversations, conversationId)
}

/** Full stored messages, used by the timeline for un-stripped tool outputs. */
export async function fetchStoredMessages(
  conversationId: string,
): Promise<UIMessage[] | null> {
  const base = await resolveAgentServerUrl()
  const response = await fetch(
    `${base}/conversations/${encodeURIComponent(conversationId)}`,
    { cache: 'no-store' },
  )
  if (response.status === 404 || response.status === 400) return null
  if (!response.ok) {
    throw new Error(`Failed to load conversation (${response.status})`)
  }
  const data = (await response.json()) as {
    conversation: { messages: UIMessage[] }
  }
  return data.conversation.messages
}

interface PendingSend {
  text: string
  files?: FileUIPart[]
  /** The tabs that were attached to it. */
  action?: ChatAction
}

const pendingSends = new Map<string, PendingSend>()
const pendingFocus = new Map<string, string>()
const focusListeners = new Set<() => void>()

/** Parks a message to send once `conversationId` has been opened. */
export function queueSendAfterOpen(conversationId: string, send: PendingSend) {
  pendingSends.set(conversationId, send)
}

/** Claims the parked send, so exactly one session sends it. */
export function takeSendAfterOpen(
  conversationId: string,
): PendingSend | undefined {
  const send = pendingSends.get(conversationId)
  pendingSends.delete(conversationId)
  return send
}

/** Asks the transcript to scroll to a message once it is on screen. */
export function requestMessageFocus(conversationId: string, messageId: string) {
  pendingFocus.set(conversationId, messageId)
  for (const listener of [...focusListeners]) listener()
}

export function peekMessageFocus(conversationId: string): string | undefined {
  return pendingFocus.get(conversationId)
}

export function clearMessageFocus(conversationId: string) {
  pendingFocus.delete(conversationId)
}

export function subscribeMessageFocus(listener: () => void): () => void {
  focusListeners.add(listener)
  return () => focusListeners.delete(listener)
}
