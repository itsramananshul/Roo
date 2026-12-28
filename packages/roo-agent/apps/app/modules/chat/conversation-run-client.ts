import type { UIMessage } from 'ai'

export interface ConversationRunState {
  conversationId: string
  runId: string
  status: 'running' | 'completed' | 'aborted' | 'failed'
  messages: UIMessage[]
  /** Where the run's stream goes on from `messages`; pass it on to join. */
  replayFrom?: number
  /** What the run went to. Absent from an older server. */
  target?: {
    type: 'browseros' | 'claude' | 'codex' | 'custom'
    agentId?: string
    providerId?: string
  }
  /** The run came from an incognito window: the chat must never be saved. */
  incognito?: boolean
}

class RunStateError extends Error {
  constructor(readonly status: number) {
    super(`Failed to load active conversation (${status})`)
  }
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
    throw new RunStateError(response.status)
  }
  const value: unknown = await response.json()
  if (!isConversationRunState(value)) {
    throw new Error('Invalid active conversation state')
  }
  return value
}

/**
 * The same, telling a conversation without a run (undefined) from one that
 * cannot be told about now: the server does not answer, or it has yet to
 * resume the run after a restart.
 */
export async function askConversationRunState(
  serverUrl: string,
  conversationId: string,
  signal?: AbortSignal,
): Promise<ConversationRunState | 'unknown' | undefined> {
  try {
    return await fetchConversationRunState(
      serverUrl,
      conversationId,
      fetch,
      signal,
    )
  } catch (error) {
    const isGone = error instanceof RunStateError && error.status === 404
    return isGone ? undefined : 'unknown'
  }
}

export function conversationReconnectUrl(
  serverUrl: string,
  conversationId: string,
  runId?: string,
  replayFrom?: number,
): string {
  const url = `${serverUrl}/chat/${encodeURIComponent(conversationId)}/stream`
  if (!runId) return url
  const from = replayFrom ? `&from=${replayFrom}` : ''
  return `${url}?runId=${encodeURIComponent(runId)}${from}`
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

/**
 * The run an idle view must start following: one of the conversation it
 * shows is in flight (started from the phone, another tab, a follow-up)
 * and the view is not following it already. None while a send or a
 * restore is under way; those show the run themselves.
 */
export function runToFollow(
  running: readonly { conversationId: string; runId: string }[],
  view: {
    conversationId: string
    idle: boolean
    restoring: boolean
    followedRun: string | undefined
  },
): string | undefined {
  if (!view.idle || view.restoring) return undefined
  const run = running.find(
    (entry) => entry.conversationId === view.conversationId,
  )
  if (!run) return undefined
  return view.followedRun === `${run.conversationId}:${run.runId}`
    ? undefined
    : run.runId
}

/**
 * Sends refused with "already running" and offered to the live run as a
 * steer, by conversation and user message. Retry must not deliver such a
 * message a second time: it waits for the handoff's outcome and sends again
 * only if no live run took the message.
 */
export class HandedOffSends {
  private readonly handoffs = new Map<string, Promise<boolean>>()

  /** Records a handoff; it resolves to whether the run took the message. */
  track(
    conversationId: string,
    messageId: string,
    handoff: Promise<boolean>,
  ): void {
    const key = `${conversationId}\0${messageId}`
    this.handoffs.set(key, handoff)
    const forget = () => {
      if (this.handoffs.get(key) === handoff) this.handoffs.delete(key)
    }
    handoff.then((handed) => {
      if (!handed) forget()
    }, forget)
  }

  /** What Retry does for the conversation's last user message. */
  async retryAction(
    conversationId: string,
    lastUserMessageId: string | undefined,
  ): Promise<'show-run' | 'resend'> {
    if (lastUserMessageId === undefined) return 'resend'
    const handoff = this.handoffs.get(`${conversationId}\0${lastUserMessageId}`)
    if (!handoff) return 'resend'
    return (await handoff.catch(() => false)) ? 'show-run' : 'resend'
  }
}
