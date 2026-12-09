import type {
  AskUserAnswerBody,
  AskUserKind,
  AskUserRequest,
} from './ask-user.api'

/**
 * Pure card logic for `ask_user` questions, shared by the side-panel card and
 * the background notifier so both agree on wording and on which question
 * belongs where.
 */

export type AskUserAction =
  | { type: 'choice'; choice: string }
  | { type: 'send' }
  | { type: 'skip' }
  | { type: 'approve' }
  | { type: 'deny' }
  | { type: 'done' }
  | { type: 'cant' }

export function askUserTitle(kind: AskUserKind): string {
  switch (kind) {
    case 'approval':
      return 'Approval needed'
    case 'takeover':
      return 'Your turn in this tab'
    default:
      return 'The agent has a question'
  }
}

/**
 * The questions a conversation's panel shows: its own, plus questions from
 * MCP clients that are not tied to any conversation (nobody else would show
 * them). Oldest first, matching the order the agent asked.
 */
export function questionsForConversation(
  requests: readonly AskUserRequest[],
  conversationId: string | undefined,
): AskUserRequest[] {
  return requests
    .filter(
      (request) =>
        !request.conversationId || request.conversationId === conversationId,
    )
    .sort((a, b) => a.createdAt - b.createdAt)
}

/**
 * Turns a button press (plus the typed text) into the body the server
 * expects, or an error to show on the card. Mirrors the server's
 * validateAnswer so the user sees the problem before a round trip.
 */
export function buildAnswer(
  request: Pick<AskUserRequest, 'kind' | 'choices'>,
  action: AskUserAction,
  typed: string,
): { body: AskUserAnswerBody } | { error: string } {
  const text = typed.trim() || undefined
  switch (action.type) {
    case 'choice':
      if (request.kind !== 'question') return { error: 'Not a question' }
      if (!request.choices.includes(action.choice)) {
        return { error: 'That choice was not offered' }
      }
      return { body: { choice: action.choice } }
    case 'send':
      if (request.kind !== 'question') return { error: 'Not a question' }
      if (!text) return { error: 'Type an answer or pick a choice' }
      return { body: { text } }
    case 'skip':
      return { body: { declined: true } }
    case 'approve':
    case 'deny':
      if (request.kind !== 'approval') return { error: 'Not an approval' }
      return {
        body: { approved: action.type === 'approve', ...(text && { text }) },
      }
    case 'done':
    case 'cant':
      if (request.kind !== 'takeover') return { error: 'Not a takeover' }
      return {
        body:
          action.type === 'done'
            ? { done: true, ...(text && { text }) }
            : { declined: true, ...(text && { text }) },
      }
  }
}

/** Questions in `requests` whose ids are not in `seen`, oldest first. */
export function newQuestions(
  requests: readonly AskUserRequest[],
  seen: ReadonlySet<string>,
): AskUserRequest[] {
  return requests
    .filter((request) => !seen.has(request.id))
    .sort((a, b) => a.createdAt - b.createdAt)
}

const NOTIFICATION_MESSAGE_CHARS = 180

/** Title and body for the desktop notification of one question. */
export function notificationFor(request: AskUserRequest): {
  title: string
  message: string
} {
  const question =
    request.question.length > NOTIFICATION_MESSAGE_CHARS
      ? `${request.question.slice(0, NOTIFICATION_MESSAGE_CHARS - 1)}…`
      : request.question
  return {
    title: `Roo: ${askUserTitle(request.kind)}`,
    message:
      request.kind === 'takeover'
        ? `${question}\nPress Done in the side panel when finished.`
        : question,
  }
}
