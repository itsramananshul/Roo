/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Runs that survive a restart.
 *
 * A run keeps going when its panel closes (ConversationRuns owns it, not the
 * HTTP response), but it lives in this process. To survive a server or
 * browser restart, each persisted run is recorded in `conversation_run_states`
 * while it is going (the row is deleted when it settles) and its conversation
 * is saved after every completed step, together with the tabs the run owns.
 * On the next start a run still recorded is resumed once, in the same
 * conversation, with a note telling the agent what happened, and gets back
 * the tabs that are still its own (matchSavedTab). The bounds below stop a
 * crash loop and keep an old task from waking up a day later.
 */

import type { BrowserContext } from '@roo/shared/schemas/browser-context'
import {
  createUIMessageStream,
  readUIMessageStream,
  type UIMessage,
  type UIMessageChunk,
  type UIMessageStreamWriter,
} from 'ai'
import type {
  RunStateRecord,
  RunTab,
} from '../../lib/conversations/run-state-store'
import { sameSite, siteOf } from '../../lib/site-api/adapters'
import type { HydratedChatRequest } from '../types'

export const RUN_RECOVERY_LIMITS = {
  /**
   * Automatic resumes in a row without a saved step in between; a run that
   * keeps dying before it gets anything done is abandoned. A resumed run
   * that saves a step starts over, so restarting the Mac during a long task
   * any number of times never abandons it.
   */
  MAX_AUTO_RESUMES: 2,
  /** A run idle (no saved step) longer than this is not woken up. */
  MAX_AGE_MS: 24 * 60 * 60 * 1000,
  /**
   * Wait after the server is listening before resuming, so the extension has
   * reconnected to receive tab groups and panel state.
   */
  START_DELAY_MS: 3_000,
} as const

export type AbandonReason =
  | 'too_old'
  | 'resume_limit'
  | 'invalid_request'
  | 'provider_unavailable'
  | 'credentials_unavailable'
  | 'resume_failed'

/** Message metadata on the internal note that opens a resumed turn. */
export interface RunResumedMetadata {
  runResumed: true
  /**
   * What the user asked, when the run was cut off before its first saved
   * step: that request never reached the saved history, so the panel shows
   * it from here.
   */
  request?: string
  /** The id that request had in the panel that sent it. */
  requestId?: string
}

/**
 * Message metadata on the internal note that continues a turn cut off by a
 * transient provider error (turn-chain.ts RESUME_AFTER_ERROR_MESSAGE), or one
 * that the user tries again.
 */
export interface TurnContinuedMetadata {
  turnContinued: true
  triedAgain?: true
}

/**
 * Message metadata on the internal note that continues a run in the access
 * mode the user picked while it was working (access-mode-change.ts).
 */
export interface AccessModeChangedMetadata {
  accessModeChanged: true
}

/** Message metadata on the note that continues a goal loop by itself. */
export interface GoalContinuedMetadata {
  goalContinued: true
}

/** Metadata of a user message the server wrote, not the user. */
export type InternalNoteMetadata =
  | RunResumedMetadata
  | TurnContinuedMetadata
  | AccessModeChangedMetadata
  | GoalContinuedMetadata

/** Message metadata on the note left in a conversation whose run was abandoned. */
export interface RunAbandonedMetadata {
  runAbandoned: AbandonReason
}

const MAX_QUOTED_REQUEST = 500

/** What the user asked, short enough to quote in a note to the agent. */
export function quoteRequest(userRequest: string): string {
  const text = userRequest.trim()
  return text.length > MAX_QUOTED_REQUEST
    ? `${withoutHalfSigns(text.slice(0, MAX_QUOTED_REQUEST))}…`
    : text
}

/** A cut may have gone through an emoji; some providers refuse the half. */
export function withoutHalfSigns(text: string): string {
  return text.replace(/\p{Surrogate}/gu, '\uFFFD')
}

export interface ResumeNoteOptions {
  /**
   * Names of the custom MCP servers the run had. Their addresses are not
   * stored, so a resumed turn runs without them.
   */
  droppedCustomMcpServers?: readonly string[]
  /** Names of files attached to the request, whose contents are not stored. */
  droppedAttachments?: readonly string[]
  /** Whether the request had text selected on the page, which is not stored. */
  hadSelectedText?: boolean
  /** The agent may find the request nowhere else, so it is quoted in full. */
  fullRequest?: boolean
  /** What the user sent since, which the agent may not have seen. */
  added?: readonly string[]
  /** What the agent was told about the work of another one. */
  handOver?: string
  /** The run has Full access, so the user's own tabs are open to it too. */
  fullAccess?: boolean
}

/**
 * The user message of a resumed turn. The original request is quoted because
 * a run interrupted before its first step finished never reached the saved
 * history.
 */
export function resumeAfterRestartMessage(
  userRequest: string,
  options: ResumeNoteOptions = {},
): string {
  const dropped = options.droppedCustomMcpServers ?? []
  const droppedAttachments = options.droppedAttachments ?? []
  const added = options.added ?? []
  const request = options.fullRequest
    ? userRequest.trim()
    : quoteRequest(userRequest)
  return [
    `[Roo restarted while you were working, so your previous turn was interrupted. The request you were working on: "${request}"]`,
    ...(added.length > 0
      ? [
          `Since that request the user also sent you this, in this order. You may not have seen all of it. Where it differs from the request, it counts:\n${added.map((text) => `"${text}"`).join('\n')}`,
        ]
      : []),
    ...(options.handOver
      ? [
          `Another agent had worked on it before you. You were told this, and may not have seen it:\n${options.handOver}`,
        ]
      : []),
    'The browser may have restarted too: tabs you opened may be gone or have new ids, and pages may have reloaded or lost what you typed. Before doing anything else, re-check the current state: list the tabs and look at the page you were working in.',
    `Tabs you were working in that Roo could recognise are yours again and show as yours in the tab list: continue in them rather than opening new ones.${options.fullAccess ? '' : ' Any other tab belongs to the user, even one that looks like yours.'}`,
    ...(dropped.length > 0
      ? [
          `The custom MCP servers this chat had connected (${dropped.join(', ')}) are not available after the restart, because their addresses are not stored. Do not try to use their tools; if the task needs them, say so, and they come back when the user sends a message.`,
        ]
      : []),
    ...(droppedAttachments.length > 0
      ? [
          `The files attached to the request (${droppedAttachments.join(', ')}) are not available after the restart, because their contents are not stored. Do not try to open or guess them; if the task needs them, say so, and ask the user to attach them again.`,
        ]
      : []),
    ...(options.hadSelectedText
      ? [
          'The text the user had selected on the page is not available after the restart, because it is not stored. Do not guess it; if the task needs it, say so, and ask the user to select it again.',
        ]
      : []),
    'Then continue the task from where you stopped. Do not redo steps that already succeeded. If your last reply already finished it, just say so. If you cannot tell whether an action went through (a submission, a message, a purchase), check before repeating it.',
  ].join('\n\n')
}

const ABANDON_TEXT: Record<AbandonReason, string> = {
  too_old: 'it started more than a day ago',
  resume_limit: 'it had already been resumed after a restart twice',
  invalid_request: 'its saved request could not be read',
  provider_unavailable: 'its model provider is no longer configured',
  credentials_unavailable:
    'its model credentials were sent with the request and are not stored',
  resume_failed: 'it could not be restarted',
}

/** The note left in a conversation whose interrupted run was not resumed. */
export function runAbandonedMessage(
  reason: AbandonReason,
  userRequest: string,
): UIMessage {
  return {
    id: crypto.randomUUID(),
    role: 'assistant',
    metadata: { runAbandoned: reason } satisfies RunAbandonedMetadata,
    parts: [
      {
        type: 'text',
        text: `This task was interrupted when Roo restarted and was not resumed automatically, because ${ABANDON_TEXT[reason]}. The request was: "${quoteRequest(userRequest)}". Send a message to continue it.`,
      },
    ],
  }
}

export interface RecoveryPlan {
  resume: RunStateRecord[]
  abandon: { record: RunStateRecord; reason: AbandonReason }[]
}

/**
 * The resume count a resume of this record would carry: one more than
 * before, or 1 when the run saved a step since it last (re)started.
 */
export function resumesInARow(record: RunStateRecord): number {
  return (record.progress.stepsSinceResume ?? 0) > 0
    ? 1
    : record.resumeCount + 1
}

/**
 * Whether the user's request is already in the saved history: a step of the
 * run, or of any resume of it, was saved. If not, the resume note carries it.
 */
export function requestInHistory(
  progress: RunStateRecord['progress'],
): boolean {
  return progress.requestSaved ?? progress.saved
}

/** What an interrupted run was working on, and what was added to that. */
export function requestInProgress(record: {
  userRequest: string
  progress: RunStateRecord['progress']
}): { text: string; added: string[]; isLater: boolean } {
  const messages = record.progress.messages ?? []
  const at = messages.findLastIndex((message) => message.isNext)
  return {
    text: messages[at]?.text ?? record.userRequest,
    added: messages.slice(at + 1).map((message) => message.text),
    isLater: at >= 0,
  }
}

/** Decides which interrupted runs to resume and which to abandon. */
export function planRunRecovery(
  records: readonly RunStateRecord[],
  now: number,
): RecoveryPlan {
  const plan: RecoveryPlan = { resume: [], abandon: [] }
  for (const record of records) {
    // A settled or stopped run deletes its row; only rows from before that
    // carry another status.
    if (record.status !== 'running') continue
    const lastActive = Math.max(
      record.startedAt,
      record.progress.lastStepAt ?? 0,
    )
    if (now - lastActive > RUN_RECOVERY_LIMITS.MAX_AGE_MS) {
      plan.abandon.push({ record, reason: 'too_old' })
    } else if (resumesInARow(record) > RUN_RECOVERY_LIMITS.MAX_AUTO_RESUMES) {
      plan.abandon.push({ record, reason: 'resume_limit' })
    } else if (Object.keys(record.request).length === 0) {
      plan.abandon.push({ record, reason: 'invalid_request' })
    } else {
      plan.resume.push(record)
    }
  }
  return plan
}

/**
 * Top-level key of the stored request that lists the names (never the
 * addresses) of the custom MCP servers the run had.
 */
export const STORED_CUSTOM_MCP_NAMES_KEY = 'customMcpServerNames'
/** Key for what the run's agent was told about another agent's work. */
export const STORED_HAND_OVER_KEY = 'handOver'
/** Names of files attached to the stored request, never their contents. */
export const STORED_ATTACHMENT_NAMES_KEY = 'attachmentNames'
/** Whether the stored request had selected text, never the text itself. */
export const STORED_SELECTED_TEXT_KEY = 'hadSelectedText'

/** Request fields that are never written to the run record. */
const UNSTORED_REQUEST_FIELDS = [
  // Credentials: a native run re-reads them from the provider table.
  'apiKey',
  'accessKeyId',
  'secretAccessKey',
  'sessionToken',
  'headers',
  // Per-message input: bulky, private, or already in the saved history.
  'attachments',
  'previousConversation',
  'selectedText',
  'selectedTextTruncated',
  'selectedTextTotalLength',
  'selectedTextSource',
  'goal',
  'retry',
] as const

/**
 * The chat request as it is stored for a resume: no credentials, no
 * attachments, no client-supplied history, and a browser context without page
 * contents, tab lists or custom MCP server addresses (which often carry a
 * token). Custom servers are kept by name only, so the resume note can say
 * they are missing.
 */
export function sanitizeRunRequest(
  request: HydratedChatRequest,
): Record<string, unknown> {
  const stored: Record<string, unknown> = { ...request }
  for (const field of UNSTORED_REQUEST_FIELDS) delete stored[field]
  const attachmentNames = (request.attachments ?? []).map(
    ({ name, mediaType }) => name || mediaType,
  )
  if (attachmentNames.length > 0) {
    stored[STORED_ATTACHMENT_NAMES_KEY] = attachmentNames
  }
  if (request.selectedText?.trim()) {
    stored[STORED_SELECTED_TEXT_KEY] = true
  }
  if (request.browserContext) {
    stored.browserContext = withoutPerMessageContext(request.browserContext)
    const names = (request.browserContext.customMcpServers ?? []).map(
      (server) => server.name,
    )
    if (names.length > 0) stored[STORED_CUSTOM_MCP_NAMES_KEY] = names
  }
  return stored
}

/** Names of the custom MCP servers a stored request had. */
export function storedCustomMcpServerNames(
  stored: Record<string, unknown>,
): string[] {
  const names = stored[STORED_CUSTOM_MCP_NAMES_KEY]
  return Array.isArray(names)
    ? names.filter((name): name is string => typeof name === 'string')
    : []
}

/** What a stored run's agent was told about another agent's work. */
export function storedHandOver(
  stored: Record<string, unknown>,
): string | undefined {
  const handOver = stored[STORED_HAND_OVER_KEY]
  return typeof handOver === 'string' ? handOver : undefined
}

/** Names of the files a stored request had attached. */
export function storedAttachmentNames(
  stored: Record<string, unknown>,
): string[] {
  const names = stored[STORED_ATTACHMENT_NAMES_KEY]
  return Array.isArray(names)
    ? names.filter((name): name is string => typeof name === 'string')
    : []
}

/** Whether a stored request had selected text. */
export function storedHadSelectedText(
  stored: Record<string, unknown>,
): boolean {
  return stored[STORED_SELECTED_TEXT_KEY] === true
}

function withoutPerMessageContext(context: BrowserContext): BrowserContext {
  const {
    selectedTabs: _selected,
    tabs: _tabs,
    customMcpServers: _custom,
    ...rest
  } = context
  if (!rest.activeTab) return rest
  const { page: _snapshot, ...activeTab } = rest.activeTab
  return { ...rest, activeTab }
}

/**
 * True when two URLs point at the same page: same origin and path. Query and
 * fragment may differ (a reload, a changed filter). An unparsable URL never
 * matches.
 */
export function isSamePage(a: string | undefined, b: string | undefined) {
  if (!a || !b) return false
  try {
    const left = new URL(a)
    const right = new URL(b)
    return left.origin === right.origin && left.pathname === right.pathname
  } catch {
    return false
  }
}

interface LivePage {
  tabId?: number
  windowId?: number
  url: string
  title: string
}

/** True when one of two addresses is on the other's host or below it. */
function isSameSite(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false
  try {
    const left = new URL(a)
    const right = new URL(b)
    return (
      left.protocol === 'https:' &&
      right.protocol === 'https:' &&
      sameSite(siteOf(left.hostname), right.hostname)
    )
  } catch {
    return false
  }
}

/**
 * The live tab that is still the one a run saved, or undefined. While the
 * browser kept running its id is enough, whatever the tab shows by now. Chrome
 * tab ids restart with the browser, so after that an id alone may name an
 * unrelated user tab; the tab must also still show the same page (origin and
 * path), or the same site where the user was signing in, which moves on.
 */
export function matchSavedTab(
  saved: Pick<RunTab, 'id' | 'signIn'> & { url?: string },
  pages: readonly LivePage[] | undefined,
  sameBrowser = false,
): LivePage | undefined {
  const page = pages?.find((candidate) => candidate.tabId === saved.id)
  if (!page) return undefined
  return sameBrowser ||
    isSamePage(page.url, saved.url) ||
    (saved.signIn && isSameSite(page.url, saved.url))
    ? page
    : undefined
}

/**
 * The stored browser context checked against the browser as it is now. Tab
 * and window ids from before a browser restart may be gone or reused, so the
 * active tab is kept (and so handed to the run again) only while it is still
 * the same one (matchSavedTab); page ids are server-internal and are always
 * re-resolved. Custom MCP servers are never stored, so none are restored.
 */
export function browserContextForResume(
  context: BrowserContext | undefined,
  pages: readonly LivePage[] | undefined,
  sameBrowser = false,
): BrowserContext | undefined {
  if (!context) return undefined
  const {
    activeTab,
    windowId,
    selectedTabs: _selected,
    tabs: _tabs,
    customMcpServers: _custom,
    ...rest
  } = context
  const live = pages ?? []
  const page = activeTab
    ? matchSavedTab(activeTab, live, sameBrowser)
    : undefined
  const windowStillOpen =
    windowId !== undefined &&
    live.some((candidate) => candidate.windowId === windowId)
  return {
    ...rest,
    ...(windowStillOpen && { windowId }),
    ...(activeTab &&
      page && {
        activeTab: { id: activeTab.id, url: page.url, title: page.title },
      }),
  }
}

/** Chunks after which the turn's progress so far is saved. */
const CHECKPOINT_CHUNKS = new Set<UIMessageChunk['type']>([
  'finish-step',
  // An ACP agent may run many tools inside one step.
  'tool-output-available',
  'tool-output-error',
])

/**
 * Passes a turn's stream through unchanged and, after each completed step,
 * hands `checkpoint` the assistant message built so far. Checkpoints run one
 * at a time; steps that finish while one is running are folded into the next.
 */
export function checkpointSteps(
  stream: ReadableStream<UIMessageChunk>,
  checkpoint: (assistant: UIMessage) => Promise<void>,
): ReadableStream<UIMessageChunk> {
  const reply = trackAssistantMessage()
  let scheduled = false
  let chain: Promise<void> = Promise.resolve()
  let version = 0
  let savedVersion = 0
  const schedule = () => {
    if (scheduled) return
    scheduled = true
    chain = chain
      .then(async () => {
        scheduled = false
        savedVersion = version
        const assistant = await reply.snapshot()
        if (assistant) await checkpoint(assistant)
      })
      .catch(() => {
        // Best effort: a failed checkpoint never interrupts the run.
        scheduled = false
      })
  }
  return stream.pipeThrough(
    new TransformStream<UIMessageChunk, UIMessageChunk>({
      transform(chunk, controller) {
        reply.push(chunk)
        controller.enqueue(chunk)
        // Step markers carry nothing; a step that ends right after its last
        // tool result would save the same reply (and rewrite the chat) twice.
        if (chunk.type !== 'start-step' && chunk.type !== 'finish-step') {
          version += 1
        }
        if (CHECKPOINT_CHUNKS.has(chunk.type) && version !== savedVersion) {
          schedule()
        }
      },
    }),
  )
}

/**
 * Builds a turn's assistant message piece by piece and copies it only when
 * asked. Replaying the whole turn for every checkpoint copied the message
 * once per piece, which blocked the server for seconds in a long run.
 *
 * `snapshot` returns what `buildAssistantMessage` would for the chunks pushed
 * so far. One snapshot at a time.
 */
function trackAssistantMessage() {
  const chunks: UIMessageChunk[] = []
  let id = ''
  let writer: UIMessageStreamWriter | undefined
  let deliver: ((message: UIMessage | undefined) => void) | undefined
  let failed: Promise<UIMessage | undefined> | undefined
  // A piece that does not fit the message ends the tracking. What came before
  // it is still progress, so it is rebuilt from the pieces, once.
  const fail = () => {
    failed ??= buildAssistantMessage(chunks)
    void failed.then((message) => deliver?.(message))
  }

  const stream = createUIMessageStream({
    generateId: () => id,
    execute: (options) => {
      writer = options.writer
      // Open for as long as the turn may send pieces.
      return new Promise<void>(() => {})
    },
    onStepEnd: ({ responseMessage }) =>
      deliver?.(withoutTrailingStepStart(responseMessage)),
    onError: () => {
      fail()
      return ''
    },
  })
  void stream.pipeTo(new WritableStream()).catch(fail)

  return {
    push(chunk: UIMessageChunk) {
      if (failed) return
      chunks.push(chunk)
      // An error chunk ends the turn; what came before it is still progress.
      // Steps are marked by `snapshot`, which is what copies the message.
      if (chunk.type === 'error' || chunk.type === 'finish-step') return
      if (chunk.type === 'start') {
        // Without an id the message would get a new one.
        id = chunk.messageId ?? id
        writer?.write({ ...chunk, messageId: id })
        return
      }
      // A copy, because a data part is kept as is and updated later.
      writer?.write({ ...chunk })
    },
    snapshot(): Promise<UIMessage | undefined> {
      if (failed) return failed
      return new Promise((resolve) => {
        deliver = resolve
        writer?.write({ type: 'finish-step' })
      })
    },
  }
}

/** A step that has only just started holds no progress yet. */
function withoutTrailingStepStart(message: UIMessage): UIMessage | undefined {
  const parts = [...message.parts]
  while (parts.at(-1)?.type === 'step-start') parts.pop()
  return parts.length > 0 ? { ...message, parts } : undefined
}

/** The assistant message the given chunks describe, as a client would build it. */
export async function buildAssistantMessage(
  chunks: readonly UIMessageChunk[],
): Promise<UIMessage | undefined> {
  const source = new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const chunk of chunks) {
        // An error chunk ends the turn; what came before it is still progress.
        if (chunk.type !== 'error') controller.enqueue(chunk)
      }
      controller.close()
    },
  })
  let last: UIMessage | undefined
  try {
    for await (const message of readUIMessageStream({
      stream: source,
      terminateOnError: false,
      onError: () => {},
    })) {
      last = message
    }
  } catch {
    // Keep whatever was built before the failure.
  }
  return last && last.parts.length > 0 ? last : undefined
}
