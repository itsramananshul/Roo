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

/** Whether that message is there because the user pressed Try again. */
export function isTriedAgainMessage(message: { metadata?: unknown }): boolean {
  return metadataFlag(message, 'triedAgain') === true
}

/**
 * The internal user message that continued a run in the access mode the user
 * picked meanwhile. The menu shows the mode, so the note is not shown.
 */
export function isAccessModeChangedMessage(message: {
  role: string
  metadata?: unknown
}): boolean {
  return (
    message.role === 'user' &&
    metadataFlag(message, 'accessModeChanged') === true
  )
}

/** The internal user message that kept a goal loop going by itself. */
export function isGoalContinuedMessage(message: {
  role: string
  metadata?: unknown
}): boolean {
  return (
    message.role === 'user' && metadataFlag(message, 'goalContinued') === true
  )
}

/**
 * The request a resume note carries when the run was cut off before its
 * first saved step, so the user's message never reached the history.
 */
export function resumedRequestOf(message: {
  role: string
  metadata?: unknown
}): string | undefined {
  if (!isRunResumedMessage(message)) return undefined
  const request = metadataFlag(message, 'request')
  return typeof request === 'string' && request.trim() ? request : undefined
}

/** The id that request had in the panel that sent it. */
export function resumedRequestIdOf(message: {
  role: string
  metadata?: unknown
}): string | undefined {
  if (resumedRequestOf(message) === undefined) return undefined
  const id = metadataFlag(message, 'requestId')
  return typeof id === 'string' ? id : undefined
}

/** Any user message the server wrote itself, not the user. */
export function isServerNote(message: {
  role: string
  metadata?: unknown
}): boolean {
  return (
    message.role === 'user' &&
    ['runResumed', 'turnContinued', 'accessModeChanged', 'goalContinued'].some(
      (flag) => metadataFlag(message, flag) === true,
    )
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
