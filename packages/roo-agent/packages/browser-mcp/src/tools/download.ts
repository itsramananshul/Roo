import { mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { ExclusiveLaneBusyError } from '@roo/browser-core/core/exclusive-lane'
import type { PendingDialog } from '@roo/browser-core/core/page-ui'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { Cause } from '@roo/browser-core/core/tab-journal'
import { z } from 'zod/v4'
import { getToolOutputDir } from '../tool-output-dir'
import { boundedByBudget, startCallBudget } from './call-budget'
import {
  claimerOf,
  type DownloadRecord,
  type DownloadTracker,
  downloadState,
  downloadsFromPage,
  downloadsOf,
  downloadTiming,
  formatDownload,
  stalledForMs,
  stallNote,
  tabsBehind,
  visibleDownloads,
} from './downloads-tracker'
import { defineTool, errorResult, textResult } from './framework'
import { recordBrowserOutputFile } from './output-file'
import { isAgentsOwn } from './own-downloads'
import { formatDialogNote, pageUiOf } from './page-ui-notes'

/**
 * How long `download` waits for a click to start a download before it reports
 * back. This is a progress report, not a cutoff: the tracker keeps watching,
 * a download that starts later is still recorded, and `downloads` with the
 * returned `since` handle waits for it. Without it, a click on something that
 * never downloads would leave the agent waiting with nothing to tell it why.
 */
export const DOWNLOAD_START_CHECK_IN_MS = 60_000

/**
 * Longest wait for another task's `download` to finish with the download
 * folder before this call gives up with "try again" (nothing clicked).
 */
const DOWNLOAD_LANE_WAIT_MS = 120_000

export const download = defineTool({
  name: 'download',
  description:
    'Click an element (by ref from the last snapshot) to trigger a file download, and save it to a Roo output file. Waits until the download finishes, however long it takes. Returns the saved path and filename. If the result says it is still downloading, or still waiting for the download to start, nothing was cancelled: call `downloads` with action "wait" and the guid or since value it gives to keep waiting. For downloads started some other way, use `downloads`.',
  input: z
    .object({
      page: z.number().int().describe('Page id from `tabs`.'),
      ref: z
        .string()
        .describe('Ref of the element that triggers the download, e.g. "e12".'),
    })
    .strict(),
  annotations: {
    title: 'Download from page',
    destructiveHint: true,
  },
  handler: async (args, ctx) => {
    const tracker = downloadsOf(ctx.session)
    if (!tracker) {
      return errorResult('download: the browser connection is unavailable.')
    }
    const budget = startCallBudget(ctx)
    // A fresh subdir avoids Chromium filename uniquifying on repeated downloads.
    const dir = await mkdtemp(join(await getToolOutputDir(), 'download-'))

    // Browser.setDownloadBehavior is browser-wide, so the private folder is
    // only in force while this call needs it, and only one call (of any agent
    // run) holds it at a time; the others queue. The folder stays set from
    // the click until Chromium has fixed where the download goes (its first
    // progress event), or for a few seconds if none begins, so that downloads
    // of the user stay out of it. Then the lane is free for other runs while
    // this call waits for the transfer. Only the first download from this page
    // that this agent caused counts as this click's; the tracker puts every
    // file where it belongs.
    let own: DownloadRecord | undefined
    const isMine = async (record: DownloadRecord) => {
      if (own || !(await isFromPage(ctx.session, tracker, record, args.page))) {
        return false
      }
      const causes = (ctx.session as Partial<BrowserSession>).downloadCauses
      const cause = await causes?.causeOf(record.guid)
      if (cause && !isLikelyOf(cause, ctx.caller?.id)) return false
      own ??= record
      return own === record
    }
    let cursor = 0
    let started: DownloadRecord | null
    let dialogOpened: PendingDialog | undefined
    let captureEnds: ReturnType<typeof setTimeout> | undefined
    try {
      started = await tracker.withCapture(
        dir,
        isMine,
        async () => {
          cursor = tracker.cursor()
          const pageUi = pageUiOf(ctx.session)
          const pending = pageUi?.pendingDialog(args.page)
          if (pending) {
            dialogOpened = pending
            return null
          }
          const start = tracker.waitForCaptured(
            cursor,
            boundedByBudget(DOWNLOAD_START_CHECK_IN_MS, budget),
            ctx.signal,
          )
          let stopWatching = () => {}
          const dialogSeen = new Promise<{
            kind: 'dialog'
            dialog: PendingDialog
          }>((resolve) => {
            if (!pageUi?.onDialog) return
            stopWatching = pageUi.onDialog(args.page, (dialog) =>
              resolve({ kind: 'dialog', dialog }),
            )
          })
          // The click itself may only return once the server has answered, so
          // it must not hold up the check-in.
          const click = ctx.session.input(args.page).click(args.ref)
          // Not once it has returned: on a slow site the user's own downloads
          // would go into this folder all that time.
          captureEnds = setTimeout(
            () => void tracker.restoreDefault().catch(() => {}),
            downloadTiming.captureMs,
          )
          let raced:
            | { kind: 'start'; record: DownloadRecord | null }
            | { kind: 'dialog'; dialog: PendingDialog }
          try {
            raced = await Promise.race([
              start.then((record) => ({ kind: 'start' as const, record })),
              dialogSeen,
              // A click that fails must still surface its error at once.
              click.then(() => new Promise<never>(() => {})),
            ])
          } finally {
            stopWatching()
          }
          if (raced.kind === 'dialog') {
            dialogOpened = raced.dialog
            clearTimeout(captureEnds)
            return null
          }
          const begun = raced.record
          if (begun) {
            clearTimeout(captureEnds)
            await tracker.waitForFolder(
              begun.guid,
              ctx.signal,
              budget.remainingMs(),
            )
          }
          return begun
        },
        {
          signal: ctx.signal,
          maxWaitMs: boundedByBudget(DOWNLOAD_LANE_WAIT_MS, budget),
        },
      )
    } catch (error) {
      if (error instanceof ExclusiveLaneBusyError) {
        return errorResult(
          `download: another task is saving a download right now, so ${args.ref} was not clicked. Call download again in a moment.`,
        )
      }
      throw error
    } finally {
      clearTimeout(captureEnds)
    }
    if (dialogOpened) {
      return textResult(
        `download: page ${args.page} opened a dialog, so the download has not started. ${formatDialogNote(dialogOpened)} Answer it, then call \`downloads\` with action "wait" and since ${cursor} to get the file if it downloads.`,
        {
          page: args.page,
          ref: args.ref,
          dialogOpen: true,
          dialog: {
            type: dialogOpened.type,
            message: dialogOpened.message.slice(0, 300),
          },
          since: cursor,
        },
      )
    }
    const outcome = {
      started,
      finished: started
        ? await tracker.waitForFinish(
            started.guid,
            ctx.signal,
            budget.remainingMs(),
          )
        : undefined,
    }
    const finished = outcome.finished
    if (!outcome.started || !finished) {
      return textResult(
        `download: no download has started yet after clicking ${args.ref}. Roo keeps watching: if the site is still preparing the file it will download (to the browser's usual download folder) once ready. Call \`downloads\` with action "wait" and since ${cursor} to wait for it, or snapshot the page if the click did nothing.`,
        {
          page: args.page,
          ref: args.ref,
          started: false,
          stillWaiting: true,
          since: cursor,
        },
      )
    }
    const refusal = await ctx.downloadRefusal?.(finished.guid, {
      signal: ctx.signal,
      budgetMs: budget.remainingMs(),
    })
    if (refusal) return errorResult(`download: ${refusal}`)
    const claimer = claimerOf(ctx.caller)
    // Other files the same click started (a "Download all" button): report
    // them too, so the job does not look finished with only the first one.
    // Only this agent's own downloads from this page count; the user's or
    // another agent's are left for their own waits and lists.
    const visible = visibleDownloads(ctx.session, tracker, ctx.caller)
    const causes = (ctx.session as Partial<BrowserSession>).downloadCauses
    const others: DownloadRecord[] = []
    for (const record of tracker.since(
      cursor,
      downloadsFromPage(ctx.session, tracker, args.page),
    )) {
      if (record.guid === finished.guid) continue
      if (visible && !visible(record)) continue
      const cause = await causes?.causeOf(record.guid)
      if (cause && !isLikelyOf(cause, ctx.caller?.id)) continue
      others.push(record)
    }
    others.sort((a, b) => a.seq - b.seq)
    const otherNote = others.length
      ? ` Other downloads started by this click: ${others.map((record) => formatDownload(record, claimer)).join('; ')}. Use \`downloads\` action="wait" with a guid to collect one.`
      : ''
    const otherData = others.map((record) => ({
      guid: record.guid,
      filename: record.suggestedFilename,
      state: downloadState(record),
      ...(record.filePath && { path: record.filePath }),
    }))
    if (finished.state === 'canceled') {
      // This call collected it: a later plain `downloads wait` moves on. The
      // other files stay uncollected so a later wait can still collect them.
      tracker.claim(finished.guid, claimer)
      return errorResult(
        finished.canceledByRoo
          ? 'download: the download was canceled.'
          : 'download: the download did not finish: the site or the connection failed, or it was canceled.' +
              longNameNote(finished.suggestedFilename),
      )
    }
    if (finished.trackingLost) {
      return textResult(
        `download: the browser connection dropped before "${finished.suggestedFilename}" finished, so it is no longer tracked and nothing was canceled. Check the browser's download folder for the file.`,
        {
          page: args.page,
          ref: args.ref,
          started: true,
          guid: finished.guid,
          state: downloadState(finished),
        },
      )
    }
    // This call collected it: a later plain `downloads wait` moves on.
    tracker.claim(finished.guid, claimer)
    for (const record of others) tracker.claim(record.guid, claimer)
    if (finished.state === 'inProgress') {
      return textResult(
        `download: still downloading ${formatDownload(finished, claimer)}.${stallNote(finished)} Nothing was cancelled; call \`downloads\` with action "wait" and guid "${finished.guid}" to keep waiting for it.${otherNote}`,
        {
          page: args.page,
          ref: args.ref,
          started: true,
          stillDownloading: true,
          ...(stalledForMs(finished) !== undefined && { stalled: true }),
          guid: finished.guid,
          receivedBytes: finished.receivedBytes,
          totalBytes: finished.totalBytes,
          ...(otherData.length > 0 && { downloads: otherData }),
        },
      )
    }

    const suggestedFilename = finished.suggestedFilename
    const path = finished.filePath ?? join(dir, suggestedFilename)
    if (isAgentsOwn(finished, ctx)) recordBrowserOutputFile(path)
    return textResult(
      `Downloaded "${suggestedFilename}" to: ${path}${otherNote}`,
      {
        page: args.page,
        ref: args.ref,
        path,
        filename: suggestedFilename,
        ...(otherData.length > 0 && { downloads: otherData }),
      },
    )
  },
})

/** File systems hold names of 255 bytes; the browser needs some for itself. */
const LONG_NAME_BYTES = 240

function longNameNote(name: string): string {
  return Buffer.byteLength(name) > LONG_NAME_BYTES
    ? ` Its file name has ${name.length} characters, which may be too long to save on this computer.`
    : ''
}

/** When to look again for the tab of a download that has just begun. */
const ORIGIN_RETRY_MS = [0, 200, 600]

/**
 * Whether `record` came from `pageId`, one of its frames, or a tab it opened.
 * A download of unknown origin counts too: the popup of a link that only
 * downloads can be gone before anyone looks.
 */
async function isFromPage(
  session: BrowserSession,
  tracker: DownloadTracker,
  record: DownloadRecord,
  pageId: number,
): Promise<boolean> {
  const pages = session.pages as Partial<BrowserSession['pages']>
  const tabId = pages.getInfo?.(pageId)?.tabId
  if (tabId === undefined) return true
  for (const wait of ORIGIN_RETRY_MS) {
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait))
    const tabs = await tabsBehind(session, tracker, record)
    if (tabs.length > 0) return tabs.includes(tabId)
  }
  return true
}

/** This agent's, or most likely: also from a page the user has opened. */
function isLikelyOf(cause: Cause, agentId: string | undefined): boolean {
  if (cause.by === 'user') return false
  if (agentId !== undefined && cause.agentId !== agentId) return false
  return cause.by === 'agent' || cause.agentDid !== undefined
}
