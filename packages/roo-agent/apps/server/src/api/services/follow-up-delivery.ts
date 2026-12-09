/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { ConversationRunAlreadyActiveError } from './conversation-runs'

/**
 * What happens to messages queued too late for a run's last turn. A run that
 * completed starts a follow-up turn with them; a stopped or failed run keeps
 * them as undelivered history. A follow-up that cannot start must not drop
 * them either: when another run became active first it takes them, and any
 * other failure keeps them as undelivered so the user sees they never
 * reached the agent.
 */
export async function deliverLeftoverMessages(input: {
  completed: boolean
  startFollowUp(): Promise<void>
  /** Queues them on the run that is live now; false when none takes them. */
  queueOnLiveRun(): boolean
  keepUndelivered(): void
  warn(error: unknown): void
}): Promise<void> {
  if (!input.completed) {
    input.keepUndelivered()
    return
  }
  try {
    await input.startFollowUp()
  } catch (error) {
    if (
      error instanceof ConversationRunAlreadyActiveError &&
      input.queueOnLiveRun()
    ) {
      return
    }
    input.warn(error)
    input.keepUndelivered()
  }
}
