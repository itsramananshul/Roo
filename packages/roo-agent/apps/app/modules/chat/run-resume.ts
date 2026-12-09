/**
 * Notes the server adds to a conversation when Roo restarts mid-run or a
 * turn is continued after a provider error
 * (apps/server/src/api/services/run-recovery.ts).
 */

function metadataFlag(message: { metadata?: unknown }, key: string): unknown {
  return typeof message.metadata === 'object' && message.metadata !== null
    ? (message.metadata as Record<string, unknown>)[key]
    : undefined
}

/**
 * The internal user message that resumed a run after a restart. The panel
 * shows it as a notice, not as something the user typed.
 */
export function isRunResumedMessage(message: {
  role: string
  metadata?: unknown
}): boolean {
  return message.role === 'user' && metadataFlag(message, 'runResumed') === true
}

/**
 * The internal user message that continued a turn cut off by a temporary
 * model provider error. Shown as a notice, not as something the user typed.
 */
export function isTurnContinuedMessage(message: {
  role: string
  metadata?: unknown
}): boolean {
  return (
    message.role === 'user' && metadataFlag(message, 'turnContinued') === true
  )
}

/** The note left when an interrupted run was not resumed. */
export function isRunAbandonedMessage(message: {
  role: string
  metadata?: unknown
}): boolean {
  return (
    message.role === 'assistant' &&
    typeof metadataFlag(message, 'runAbandoned') === 'string'
  )
}
