import { mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { ExclusiveLaneBusyError } from '@roo/browser-core/core/exclusive-lane'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { Cause } from '@roo/browser-core/core/tab-journal'
import { z } from 'zod/v4'
import { getToolOutputDir } from '../tool-output-dir'
import { boundedByBudget, startCallBudget } from './call-budget'
import {
  claimerOf,
  type DownloadRecord,
  type DownloadTracker,
  downloadsOf,
  downloadTiming,
  formatDownload,
  stalledForMs,
  stallNote,
  tabsBehind,
} from './downloads-tracker'
import { defineTool, errorResult, textResult } from './framework'
import { recordBrowserOutputFile } from './output-file'
import { isAgentsOwn } from './own-downloads'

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
    let captureEnds: ReturnType<typeof setTimeout> | undefined
    try {
      started = await tracker.withCapture(
        dir,
        isMine,
        async () => {
          cursor = tracker.cursor()
          const start = tracker.waitForCaptured(
            cursor,
            boundedByBudget(DOWNLOAD_START_CHECK_IN_MS, budget),
            ctx.signal,
          )
          // The click itself may only return once the server has answered, so
          // it must not hold up the check-in.
          const click = ctx.session.input(args.page).click(args.ref)
          // Not once it has returned: on a slow site the user's own downloads
          // would go into this folder all that time.
          captureEnds = setTimeout(
            () => void tracker.restoreDefault().catch(() => {}),
            downloadTiming.captureMs,
          )
          const begun = await Promise.race([start, click.then(() => start)])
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
    if (finished.state === 'inProgress') {
      return textResult(
        `download: still downloading ${formatDownload(finished, claimerOf(ctx.caller))}.${stallNote(finished)} Nothing was cancelled; call \`downloads\` with action "wait" and guid "${finished.guid}" to keep waiting for it.`,
        {
          page: args.page,
          ref: args.ref,
          started: true,
          stillDownloading: true,
          ...(stalledForMs(finished) !== undefined && { stalled: true }),
          guid: finished.guid,
          receivedBytes: finished.receivedBytes,
          totalBytes: finished.totalBytes,
        },
      )
    }
    // This call collected it: a later plain `downloads wait` moves on.
    tracker.claim(finished.guid, claimerOf(ctx.caller))
    if (finished.state === 'canceled') {
      return errorResult('download: the download was canceled.')
    }

    const suggestedFilename = finished.suggestedFilename
    const path = finished.filePath ?? join(dir, suggestedFilename)
    if (isAgentsOwn(finished, ctx)) recordBrowserOutputFile(path)
    return textResult(`Downloaded "${suggestedFilename}" to: ${path}`, {
      page: args.page,
      ref: args.ref,
      path,
      filename: suggestedFilename,
    })
  },
})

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
