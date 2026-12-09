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
 * and its conversation is saved after every completed step. On the next start
 * a run still marked `running` is resumed once, in the same conversation, with
 * a note telling the agent what happened. The bounds below stop a crash loop
 * and keep an old task from waking up a day later.
 */

import type { BrowserContext } from '@roo/shared/schemas/browser-context'
import { readUIMessageStream, type UIMessage, type UIMessageChunk } from 'ai'
import type { RunStateRecord } from '../../lib/conversations/run-state-store'
import type { HydratedChatRequest } from '../types'

export const RUN_RECOVERY_LIMITS = {
  /** Automatic resumes of one run; a run interrupted again is abandoned. */
  MAX_AUTO_RESUMES: 2,
  /** A run that started longer ago than this is not woken up. */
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
}

/** Message metadata on the note left in a conversation whose run was abandoned. */
export interface RunAbandonedMetadata {
  runAbandoned: AbandonReason
}

const MAX_QUOTED_REQUEST = 500

function quoteRequest(userRequest: string): string {
  const text = userRequest.trim()
  return text.length > MAX_QUOTED_REQUEST
    ? `${text.slice(0, MAX_QUOTED_REQUEST)}…`
    : text
}

/**
 * The user message of a resumed turn. The original request is quoted because
 * a run interrupted before its first step finished never reached the saved
 * history.
 */
export function resumeAfterRestartMessage(userRequest: string): string {
  return [
    `[Roo restarted while you were working, so your previous turn was interrupted. The request you were working on: "${quoteRequest(userRequest)}"]`,
    'The browser may have restarted too: tabs you opened may be gone or have new ids, and pages may have reloaded or lost what you typed. Before doing anything else, re-check the current state: list the tabs and look at the page you were working in.',
    'Then continue the task from where you stopped. Do not redo steps that already succeeded. If you cannot tell whether an action went through (a submission, a message, a purchase), check before repeating it.',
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

/** Decides which interrupted runs to resume and which to abandon. */
export function planRunRecovery(
  records: readonly RunStateRecord[],
  now: number,
): RecoveryPlan {
  const plan: RecoveryPlan = { resume: [], abandon: [] }
  for (const record of records) {
    // A stopped run is settled as `aborted`, so it never reaches this list.
    if (record.status !== 'running') continue
    if (now - record.startedAt > RUN_RECOVERY_LIMITS.MAX_AGE_MS) {
      plan.abandon.push({ record, reason: 'too_old' })
    } else if (record.resumeCount >= RUN_RECOVERY_LIMITS.MAX_AUTO_RESUMES) {
      plan.abandon.push({ record, reason: 'resume_limit' })
    } else if (Object.keys(record.request).length === 0) {
      plan.abandon.push({ record, reason: 'invalid_request' })
    } else {
      plan.resume.push(record)
    }
  }
  return plan
}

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
  'selectedTextSource',
  'goal',
] as const

/**
 * The chat request as it is stored for a resume: no credentials, no
 * attachments, no client-supplied history, and a browser context without page
 * contents or tab lists.
 */
export function sanitizeRunRequest(
  request: HydratedChatRequest,
): Record<string, unknown> {
  const stored: Record<string, unknown> = { ...request }
  for (const field of UNSTORED_REQUEST_FIELDS) delete stored[field]
  if (request.browserContext) {
    stored.browserContext = withoutPerMessageContext(request.browserContext)
  }
  return stored
}

function withoutPerMessageContext(context: BrowserContext): BrowserContext {
  const { selectedTabs: _selected, tabs: _tabs, ...rest } = context
  if (!rest.activeTab) return rest
  const { page: _snapshot, ...activeTab } = rest.activeTab
  return { ...rest, activeTab }
}

/**
 * The stored browser context checked against the browser as it is now. Tab
 * and window ids from before a browser restart may be gone or reused, so only
 * ones that still exist are kept; page ids are server-internal and are always
 * re-resolved.
 */
export function browserContextForResume(
  context: BrowserContext | undefined,
  pages:
    | readonly {
        tabId?: number
        windowId?: number
        url: string
        title: string
      }[]
    | undefined,
): BrowserContext | undefined {
  if (!context) return undefined
  const {
    activeTab,
    windowId,
    selectedTabs: _selected,
    tabs: _tabs,
    ...rest
  } = context
  const live = pages ?? []
  const page = activeTab
    ? live.find((candidate) => candidate.tabId === activeTab.id)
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
  const chunks: UIMessageChunk[] = []
  let scheduled = false
  let chain: Promise<void> = Promise.resolve()
  const schedule = () => {
    if (scheduled) return
    scheduled = true
    chain = chain
      .then(async () => {
        scheduled = false
        const assistant = await buildAssistantMessage(chunks.slice())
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
        chunks.push(chunk)
        controller.enqueue(chunk)
        if (CHECKPOINT_CHUNKS.has(chunk.type)) schedule()
      },
    }),
  )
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
