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

/** The questions a scheduled run waits on, for its result. Oldest first. */
export function questionsOfScheduledRun(
  requests: readonly AskUserRequest[],
  runId: string,
): AskUserRequest[] {
  return requests
    .filter((request) => request.scheduledRunId === runId)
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
      return {
        body: { choice: action.choice, ...(text && { text }) },
      }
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

/**
 * The same text in pieces, cut only where 500 characters follow each other
 * without a space. A browser needs seconds to wrap 100,000 of those in one go;
 * with a place to break (`<wbr>`) between the pieces it takes a moment.
 */
export function wrappablePieces(text: string): string[] {
  return text.split(/(\S{500})/u).filter(Boolean)
}

const NOTIFICATION_MESSAGE_CHARS = 180
/** What a notification shows for certain, on a Mac and on Windows. */
const NOTIFICATION_VISIBLE_CHARS = 80
const NOTIFICATION_BUTTON_CHARS = 20

/** Title and body for the desktop notification of one question. */
export function notificationFor(request: AskUserRequest): {
  title: string
  message: string
} {
  // The notification must say where to answer: the card is in Roo's side
  // panel, which a click opens on the question's tab.
  const where =
    request.kind === 'takeover'
      ? 'Click to open the tab; press Done in the side panel when finished.'
      : 'Click to answer in Roo.'
  const room = NOTIFICATION_MESSAGE_CHARS - where.length - 1
  const question =
    request.question.length > room
      ? `${request.question.slice(0, room - 1)}…`
      : request.question
  return {
    title:
      request.kind === 'takeover'
        ? 'Roo needs you in a tab'
        : 'Roo needs your answer',
    message: `${question}\n${where}`,
  }
}

/**
 * Whether a panel should keep polling for questions: while it streams the
 * run, or while the server lists its conversation as running.
 */
export function runMayAsk(
  status: string,
  conversationId: string | undefined,
  runningIds: readonly string[] | undefined,
): boolean {
  if (status === 'streaming' || status === 'submitted') return true
  return (
    conversationId !== undefined &&
    Boolean(runningIds?.includes(conversationId))
  )
}

/** The question is sure to be readable to its end in a notification. */
function fitsNotification(
  request: Pick<
    AskUserRequest,
    'question' | 'choices' | 'closeTabs' | 'incomplete'
  >,
): boolean {
  return (
    !request.incomplete &&
    !request.closeTabs?.length &&
    request.question.length <= NOTIFICATION_VISIBLE_CHARS &&
    !request.question.includes('\n') &&
    request.choices.every(({ length }) => length <= NOTIFICATION_BUTTON_CHARS)
  )
}

/**
 * The buttons of a notification: approve/deny, or a question's choices when
 * there are at most two. Nobody can answer what they cannot read, so without
 * the whole question on the notification there is only "Open", which has no
 * answer. Anything else is answered in the side panel.
 */
export function notificationButtons(
  request: Pick<
    AskUserRequest,
    'kind' | 'question' | 'choices' | 'closeTabs' | 'incomplete'
  >,
): Array<{ title: string; answer?: AskUserAnswerBody }> {
  const answerable =
    request.kind === 'approval' ||
    (request.kind === 'question' &&
      request.choices.length > 0 &&
      request.choices.length <= 2)
  if (answerable && !fitsNotification(request)) return [{ title: 'Open' }]
  if (request.kind === 'approval') {
    return [
      { title: 'Approve', answer: { approved: true } },
      { title: 'Deny', answer: { approved: false } },
    ]
  }
  return answerable
    ? request.choices.map((choice) => ({ title: choice, answer: { choice } }))
    : []
}

export interface RevealDeps {
  /** Resolves the tab, or rejects/undefined when it no longer exists. */
  getTab(tabId: number): Promise<{ id?: number; windowId?: number } | undefined>
  activeTab(): Promise<{ id?: number; windowId?: number } | undefined>
  activateTab(tabId: number): Promise<void>
  focusWindow(windowId: number): Promise<void>
  openPanel(target: { tabId: number; windowId: number }): Promise<void>
}

/**
 * Brings a question in front of the user: the first candidate tab that still
 * exists (the conversation's panel tab, then the question's own tab), else
 * the active tab; its window is focused and its side panel opened. Returns
 * the tab used. A closed candidate is skipped instead of ending the click.
 */
export async function revealQuestion(
  candidates: ReadonlyArray<number | undefined>,
  deps: RevealDeps,
): Promise<number | undefined> {
  let tab: { id?: number; windowId?: number } | undefined
  for (const tabId of new Set(candidates)) {
    if (tabId === undefined) continue
    tab = await deps.getTab(tabId).catch(() => undefined)
    if (tab?.id !== undefined) break
  }
  if (tab?.id === undefined) tab = await deps.activeTab()
  if (tab?.id === undefined || tab.windowId === undefined) return undefined
  await deps.activateTab(tab.id)
  await deps.focusWindow(tab.windowId)
  await deps.openPanel({ tabId: tab.id, windowId: tab.windowId })
  return tab.id
}
