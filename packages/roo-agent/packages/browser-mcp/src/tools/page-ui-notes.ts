import type {
  FileChooserRequest,
  PageUiTracker,
  PendingDialog,
  PopupRecord,
} from '@roo/browser-core/core/page-ui'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { safeSliceEnd } from './token-estimate'

/**
 * Shared glue between browser-core's PageUiTracker and the tools that must
 * mention browser UI outside the page (snapshot, act, read, dialog,
 * file_chooser, popups). Every line here is model-facing, so page-controlled
 * strings (dialog messages, popup URLs) are quoted and bounded.
 */

const MAX_QUOTED_CHARS = 300

/** The tracker, or undefined for lightweight BrowserSession fakes in tests. */
export function pageUiOf(session: BrowserSession): PageUiTracker | undefined {
  const tracker = (session as { pageUi?: PageUiTracker }).pageUi
  return tracker?.supported ? tracker : undefined
}

/** JSON-quotes page text so quotes or newlines in it cannot pose as our own words. */
export function quotePageText(text: string): string {
  const bounded =
    text.length > MAX_QUOTED_CHARS
      ? `${text.slice(0, safeSliceEnd(text, MAX_QUOTED_CHARS))}…`
      : text
  return JSON.stringify(bounded)
}

export function formatDialogNote(dialog: PendingDialog): string {
  const article = dialog.type === 'alert' ? 'An' : 'A'
  const kind =
    dialog.type === 'beforeunload' ? 'leave-page (beforeunload)' : dialog.type
  const prompt =
    dialog.type === 'prompt' && dialog.defaultPrompt
      ? ` (default answer ${quotePageText(dialog.defaultPrompt)})`
      : ''
  return `${article} ${kind} dialog is open on page ${dialog.pageId}: ${quotePageText(dialog.message)}${prompt}. The page is blocked until it is answered; use \`dialog\` to accept or dismiss it.`
}

export function formatFileChooserNote(request: FileChooserRequest): string {
  const many = request.mode === 'selectMultiple' ? 'several files' : 'one file'
  return `A file chooser is waiting on page ${request.pageId} (accepts ${many}). Use \`file_chooser\` action="choose" with files, or action="cancel".`
}

export function formatPopupNote(
  popup: PopupRecord,
  pageId: number | undefined,
): string {
  const where = pageId === undefined ? 'a new tab' : `tab ${pageId}`
  return `Opened ${where}: ${quotePageText(popup.url || 'about:blank')}${pageId === undefined ? ' (call `tabs` list to get its page id)' : ' (use that page id with other tools, or `tabs` focus to show it)'}.`
}

export function formatBlockedPopupNote(popup: PopupRecord): string {
  return `The browser blocked a popup to ${quotePageText(popup.url || 'about:blank')}, so no new tab was opened.`
}

export type DialogRace<T> =
  | { kind: 'done'; value: T }
  | { kind: 'dialog'; dialog: PendingDialog }

/**
 * Runs page work that a JavaScript dialog would block (the renderer cannot
 * ack input or answer Runtime/DOM calls while a dialog is up), returning as
 * soon as a dialog opens on that page instead of waiting for the work. The
 * abandoned work resolves on its own once the dialog is answered; its result
 * or error is dropped.
 */
export async function raceDialog<T>(
  tracker: PageUiTracker | undefined,
  pageId: number,
  work: () => Promise<T>,
): Promise<DialogRace<T>> {
  if (!tracker) return { kind: 'done', value: await work() }
  const pending = tracker.pendingDialog(pageId)
  if (pending) return { kind: 'dialog', dialog: pending }

  let unsubscribe = () => {}
  const opened = new Promise<DialogRace<T>>((resolve) => {
    unsubscribe = tracker.onDialog(pageId, (dialog) =>
      resolve({ kind: 'dialog', dialog }),
    )
  })
  const running = work()
  try {
    return await Promise.race([
      running.then((value): DialogRace<T> => ({ kind: 'done', value })),
      opened,
    ])
  } finally {
    unsubscribe()
    running.catch(() => {})
  }
}

/**
 * Answers JavaScript dialogs on a tab a tool opened for itself (a crawl
 * worker, a hidden player copy, a background read). Nobody sees those tabs, so
 * a dialog there froze the tool's page work with nobody to answer it. Alerts
 * and leave-page prompts are accepted; confirm and prompt are dismissed, so
 * the page takes no action on the agent's behalf. Returns an unsubscribe.
 */
export function answerDialogsOnOwnTab(
  browser: BrowserSession,
  pageId: number,
  onAnswered?: (dialog: PendingDialog) => void,
): () => void {
  const tracker = pageUiOf(browser)
  if (!tracker) return () => {}
  const answer = (dialog: PendingDialog) => {
    void (async () => {
      const { session } = await browser.pages.getSession(pageId, {
        allowUnresponsive: true,
      })
      await session.Page.handleJavaScriptDialog({
        accept: dialog.type === 'alert' || dialog.type === 'beforeunload',
      })
      tracker.clearDialog(pageId)
      onAnswered?.(dialog)
    })().catch(() => {})
  }
  const pending = tracker.pendingDialog(pageId)
  if (pending) answer(pending)
  return tracker.onDialog(pageId, answer)
}
