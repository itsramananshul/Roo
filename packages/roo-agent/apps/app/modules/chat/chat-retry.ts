/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

export interface RetryLastTurnInput {
  conversation: string
  lastUserMessageId: string | undefined
  retryAction: (
    conversation: string,
    lastUserMessageId: string | undefined,
  ) => Promise<'show-run' | 'resend'>
  clearError: () => void
  isSameConversation: (conversation: string) => boolean
  resend: () => Promise<void>
  showRun: (conversation: string) => Promise<void>
}

/**
 * Retries the last turn. The visible error belongs to the failed attempt, so
 * it is cleared as soon as Retry starts, whichever branch runs.
 */
export async function runRetryLastTurn(
  input: RetryLastTurnInput,
): Promise<void> {
  input.clearError()
  const action = await input.retryAction(
    input.conversation,
    input.lastUserMessageId,
  )
  if (!input.isSameConversation(input.conversation)) return
  if (action === 'resend') {
    await input.resend()
    return
  }
  await input.showRun(input.conversation)
}
