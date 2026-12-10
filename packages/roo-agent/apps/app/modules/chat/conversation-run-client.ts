import type { UIMessage } from 'ai'

export interface ConversationRunState {
  conversationId: string
  runId: string
  status: 'running' | 'completed' | 'aborted' | 'failed'
  messages: UIMessage[]
}

export async function fetchConversationRunState(
  serverUrl: string,
  conversationId: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<ConversationRunState> {
  const response = await fetchImpl(
    `${serverUrl}/chat/${encodeURIComponent(conversationId)}/state`,
    { cache: 'no-store', ...(signal && { signal }) },
  )
  if (!response.ok) {
    throw new Error(`Failed to load active conversation (${response.status})`)
  }
  const value: unknown = await response.json()
  if (!isConversationRunState(value)) {
    throw new Error('Invalid active conversation state')
  }
  return value
}

export function conversationReconnectUrl(
  serverUrl: string,
  conversationId: string,
  runId?: string,
): string {
  const url = `${serverUrl}/chat/${encodeURIComponent(conversationId)}/stream`
  return runId ? `${url}?runId=${encodeURIComponent(runId)}` : url
}

/** Conversations with a turn in flight, for badges in the conversation list. */
export async function fetchRunningConversationIds(
  serverUrl: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<string[]> {
  const response = await fetchImpl(`${serverUrl}/chat/runs`, {
    cache: 'no-store',
    ...(signal && { signal }),
  })
  if (!response.ok) {
    throw new Error(`Failed to load running conversations (${response.status})`)
  }
  const value: unknown = await response.json()
  const conversationIds = (value as { conversationIds?: unknown })
    ?.conversationIds
  if (
    !Array.isArray(conversationIds) ||
    !conversationIds.every((id) => typeof id === 'string')
  ) {
    throw new Error('Invalid running conversations')
  }
  return conversationIds
}

function isConversationRunState(value: unknown): value is ConversationRunState {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.conversationId === 'string' &&
    typeof candidate.runId === 'string' &&
    ['running', 'completed', 'aborted', 'failed'].includes(
      String(candidate.status),
    ) &&
    Array.isArray(candidate.messages)
  )
}

/**
 * Asks the server to stop a conversation's run. Resolves false when the stop
 * was not confirmed (server unreachable or refused): the run may still be
 * going, and the caller must not show it as stopped.
 */
export async function requestConversationStop(
  serverUrl: string,
  conversationId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  try {
    const response = await fetchImpl(
      `${serverUrl}/chat/${encodeURIComponent(conversationId)}/stop`,
      { method: 'POST' },
    )
    return response.ok
  } catch {
    return false
  }
}

/**
 * What a steer's response means: queued on the live run; the run ended
 * between the click and the request (409), so it becomes a new turn; or a
 * failure, where the text must stay with the user rather than be resent.
 */
export function steerOutcome(status: number): 'queued' | 'new-turn' | 'failed' {
  if (status >= 200 && status < 300) return 'queued'
  return status === 409 ? 'new-turn' : 'failed'
}

/**
 * A send refused because the conversation's run is still going (the panel
 * looked idle: reopened mid-run, a follow-up turn, a dropped stream). The
 * message is not lost: it can go to that run as a steer.
 */
export function isRunAlreadyActiveError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return message.includes('An agent turn is already running')
}

/**
 * After a turn settles with queued messages, whether this view must attach
 * to the run itself: a follow-up run is going and this view is not already
 * following it. Panel routing is no substitute: a conversation opened from
 * history, or shown in the new-tab chat, has none for its tab.
 */
export function mustFollowRun(
  status: ConversationRunState['status'],
  alreadyFollowing: boolean,
): boolean {
  return status === 'running' && !alreadyFollowing
}

/**
 * A send refused with "already running": hands the text to the live run as
 * a steer and follows that run, but only once the server confirms a run is
 * live. An ACP session can refuse while no run is going (it is still
 * winding down); a steer then comes back as a new turn, that turn is refused
 * again, and handing it off blindly would loop. Without a live run the
 * refusal stays on screen for the user to retry.
 */
export async function handOffRefusedSend(input: {
  isRunLive(): Promise<boolean>
  isStillShown(): boolean
  steer(): void
  follow(): void
}): Promise<boolean> {
  const live = await input.isRunLive().catch(() => false)
  if (!live || !input.isStillShown()) return false
  input.steer()
  input.follow()
  return true
}
