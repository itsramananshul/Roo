import type { PendingDialog, PopupRecord } from '@roo/browser-core/core/page-ui'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { downloadsFromPage, downloadsOf } from './downloads-tracker'
import { setIntercept } from './file-chooser'
import {
  type DialogRace,
  formatBlockedPopupNote,
  formatDialogNote,
  formatFileChooserNote,
  formatPopupNote,
  pageUiOf,
  raceDialog,
} from './page-ui-notes'
import { resolvePopups } from './popups'

/**
 * Wraps one `act` action with the browser UI it may open outside the page:
 *
 *   before   refuse if a dialog already blocks the page; note popup and
 *            download cursors; intercept file choosers for click-like kinds
 *   during   race the action against a JavaScript dialog opening (the input
 *            ack never arrives while one is up)
 *   after    stop intercepting; report the dialog, the chooser now waiting
 *            for `file_chooser choose`, tabs the action opened, and
 *            downloads it started
 *
 * Every step is best effort except the dialog race: a failure to observe UI
 * must never fail the action itself.
 */

/** Kinds that can open a file chooser (user activation + click or key). */
const CHOOSER_KINDS = new Set(['click', 'click_at', 'press'])
/** The chooser event can trail the input ack by a moment. */
const CHOOSER_SETTLE_MS = 100
/** Page.windowOpen precedes Target.targetCreated; poll briefly to pair them. */
const POPUP_SETTLE_STEP_MS = 100
const POPUP_SETTLE_STEPS = 10

export type ActUiOutcome<T> =
  | { status: 'blocked'; dialog: PendingDialog; note: string }
  | {
      status: 'dialog'
      dialog: PendingDialog
      notes: string[]
      data: Record<string, unknown>
    }
  | {
      status: 'done'
      value: T
      notes: string[]
      data: Record<string, unknown>
    }

export async function runWithBrowserUi<T>(
  session: BrowserSession,
  pageId: number,
  kind: string,
  work: () => Promise<T>,
): Promise<ActUiOutcome<T>> {
  const tracker = pageUiOf(session)
  if (!tracker) {
    return { status: 'done', value: await work(), notes: [], data: {} }
  }
  const blocking = tracker.pendingDialog(pageId)
  if (blocking) {
    return {
      status: 'blocked',
      dialog: blocking,
      note: formatDialogNote(blocking),
    }
  }

  const downloads = downloadsOf(session)
  await Promise.all([
    tracker.ensureTargetDiscovery().catch(() => {}),
    downloads?.ensureEvents().catch(() => {}),
  ])
  const popupCursor = tracker.popupCursor()
  const downloadCursor = downloads?.cursor()

  let intercepting = false
  if (CHOOSER_KINDS.has(kind) && !tracker.isChooserArmed(pageId)) {
    intercepting = await setIntercept(session, tracker, pageId, true)
      .then(() => true)
      .catch(() => false)
  }

  let race: DialogRace<T>
  try {
    race = await raceDialog(tracker, pageId, work)
  } finally {
    if (intercepting) {
      // Chromium forwards this command to the renderer, which a pending
      // dialog freezes: then it is sent without waiting and takes effect
      // once the dialog is answered.
      const blocked = Boolean(tracker.pendingDialog(pageId))
      if (!blocked && !tracker.pendingFileChooser(pageId)) {
        await delay(CHOOSER_SETTLE_MS)
      }
      const disarm = setIntercept(session, tracker, pageId, false).catch(
        () => {},
      )
      if (blocked) tracker.setChooserArmed(pageId, false)
      else await disarm
    }
  }

  const notes: string[] = []
  const data: Record<string, unknown> = {}
  if (race.kind === 'dialog') {
    notes.push(formatDialogNote(race.dialog))
    data.dialog = {
      type: race.dialog.type,
      message: race.dialog.message,
    }
  }

  const chooser = tracker.pendingFileChooser(pageId)
  if (chooser) {
    notes.push(formatFileChooserNote(chooser))
    data.fileChooser = { mode: chooser.mode }
  }

  let opened = tracker
    .popupsSince(popupCursor)
    .filter((popup) => popup.openerPageId === pageId)
  for (
    let step = 0;
    step < POPUP_SETTLE_STEPS &&
    opened.some((popup) => !popup.middleClick && popup.targetId === undefined);
    step++
  ) {
    await delay(POPUP_SETTLE_STEP_MS)
    opened = tracker
      .popupsSince(popupCursor)
      .filter((popup) => popup.openerPageId === pageId)
  }
  const reachable = opened.filter((popup) => popup.targetId !== undefined)
  const explained = new Set<PopupRecord>()
  const blocked = opened.filter((popup) => {
    if (popup.targetId !== undefined) return false
    // A middle click on something that opens no tab is not a blocked popup.
    if (popup.middleClick) return false
    // Only a tab whose own Page.windowOpen is missing can belong to this one.
    const match = reachable.find(
      (other) =>
        !explained.has(other) &&
        other.userGesture === undefined &&
        other.openerPageId === popup.openerPageId &&
        samePopupUrl(popup.url, other.url),
    )
    if (match) {
      explained.add(match)
      return false
    }
    return true
  })
  for (const popup of blocked) notes.push(formatBlockedPopupNote(popup))
  if (blocked.length > 0) {
    data.blockedPopups = blocked.map((popup) => popup.url)
  }
  if (reachable.length > 0) {
    const resolved = await resolvePopups(session, reachable)
    for (const entry of resolved) {
      notes.push(
        formatPopupNote({ ...entry.popup, url: entry.url }, entry.pageId),
      )
    }
    data.opened = resolved.map((entry) => ({
      ...(entry.pageId !== undefined && { page: entry.pageId }),
      url: entry.url,
    }))
  }

  if (downloads && downloadCursor !== undefined) {
    // Only this page's downloads: another agent's tab may start one while
    // this action runs, and it must not be reported as this click's.
    const started = downloads.since(
      downloadCursor,
      downloadsFromPage(session, downloads, pageId),
    )
    for (const record of started) {
      notes.push(
        `Download started: ${JSON.stringify(record.suggestedFilename)} (guid ${record.guid}, ${record.state}). Use \`downloads\` action="wait" to get the saved file.`,
      )
    }
    if (started.length > 0) {
      data.downloads = started.map((record) => ({
        guid: record.guid,
        filename: record.suggestedFilename,
        state: record.state,
      }))
    }
  }

  return race.kind === 'dialog'
    ? { status: 'dialog', dialog: race.dialog, notes, data }
    : { status: 'done', value: race.value, notes, data }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Whether a target that paired with another record names the same popup. */
function samePopupUrl(requested: string, created: string): boolean {
  if (
    !requested ||
    !created ||
    requested === 'about:blank' ||
    created === 'about:blank'
  )
    return true
  if (requested === created) return true
  try {
    return new URL(requested).href === new URL(created).href
  } catch {
    return false
  }
}
