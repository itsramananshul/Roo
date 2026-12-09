import type { PendingSteer } from './steer-queue.hooks'

/**
 * A message this panel sent to the live run. It is shown above the composer
 * rather than added to the transcript: inserting a user message into useChat
 * while it streams makes ai@7 push a second copy of the streaming assistant
 * message under the same id. The server's history (fetched when the run ends)
 * puts it where the agent actually received it.
 */
export interface LocalSteer {
  id: string
  text: string
  /** The server accepted it (202); until then it is still being sent. */
  posted: boolean
}

export type SteerChipState = 'sending' | 'queued' | 'delivering' | 'sent'

export interface SteerChipView {
  id: string
  text: string
  state: SteerChipState
  /** Only a message still waiting in the server queue can change. */
  editable: boolean
}

/**
 * Merges this panel's sent messages with the server queue. A posted message
 * that left the queue has been handed to the agent ("sent"); queue entries
 * from another panel are shown too, since they belong to the same run.
 */
export function steerChipViews(
  local: readonly LocalSteer[],
  queued: readonly PendingSteer[],
): SteerChipView[] {
  const byId = new Map(queued.map((steer) => [steer.id, steer]))
  const views: SteerChipView[] = local.map((steer) => {
    const server = byId.get(steer.id)
    if (server) {
      byId.delete(steer.id)
      return {
        id: server.id,
        text: server.text,
        state: server.state,
        editable: server.state === 'queued',
      }
    }
    return {
      id: steer.id,
      text: steer.text,
      state: steer.posted ? 'sent' : 'sending',
      editable: false,
    }
  })
  for (const server of byId.values()) {
    views.push({
      id: server.id,
      text: server.text,
      state: server.state,
      editable: server.state === 'queued',
    })
  }
  return views
}

/** Applies a queue edit (or a cancel, with null) to the local copy. */
export function reviseLocalSteers(
  local: readonly LocalSteer[],
  id: string,
  text: string | null,
): LocalSteer[] {
  if (text === null) return local.filter((steer) => steer.id !== id)
  return local.map((steer) => (steer.id === id ? { ...steer, text } : steer))
}

/**
 * True for a user message the server kept after Stop or a failure: the user
 * typed it while the agent worked, and the run ended before it was delivered.
 */
export function isUndeliveredSteerMessage(message: {
  role: string
  metadata?: unknown
}): boolean {
  return (
    message.role === 'user' &&
    typeof message.metadata === 'object' &&
    message.metadata !== null &&
    (message.metadata as { undeliveredSteer?: unknown }).undeliveredSteer ===
      true
  )
}

/** What the composer sends to resume a paused goal. */
export const GOAL_RESUME_MESSAGE = 'Continue working on the goal.'
