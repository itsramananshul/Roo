import { isAbsolute, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod/v4'
import { getToolOutputDir } from '../tool-output-dir'
import { boundedByBudget, startCallBudget } from './call-budget'
import { DOWNLOAD_START_CHECK_IN_MS } from './download'
import {
  claimerOf,
  type DownloadRecord,
  downloadState,
  downloadsOf,
  formatDownload,
  stalledForMs,
  stallNote,
  visibleDownloads,
} from './downloads-tracker'
import { defineTool, errorResult, textResult } from './framework'
import { noteOutputSource, recordBrowserOutputFile } from './output-file'
import { isAgentsOwn } from './own-downloads'

function toStructured(record: DownloadRecord) {
  return {
    guid: record.guid,
    filename: record.suggestedFilename,
    url: record.url,
    state: downloadState(record),
    receivedBytes: record.receivedBytes,
    totalBytes: record.totalBytes,
    ...(record.filePath && { path: record.filePath }),
  }
}

/**
 * `downloads`: downloads the browser has started since the agent began
 * watching (any tab, including ones the user started), with wait and cancel.
 * Bookkeeping lives in downloads-tracker.ts. With many agents at once, a
 * caller sees and collects only downloads that did not come from another
 * running agent's tabs, and "collected" is tracked per caller.
 */
export const downloads = defineTool({
  name: 'downloads',
  description:
    'Track browser downloads, including ones a page started on its own or the user started. `list` shows recent downloads (newest first) with state and saved path. `wait` blocks until a download finishes and returns its path: without guid it returns the oldest download no wait has collected yet (even one that already finished before you called wait), or waits for the next one to start; with since, the first one that starts after that point and returns its path. A download in progress is waited for with no time limit; if none starts within a minute it says so, so check the page before waiting again. If wait says it is still downloading, call it again with the guid it gives. `cancel` stops an in-progress download; cancel only downloads the agent started or the user asked to stop. Downloads started before the agent first used a page tool are not listed. To click something and save the file in one step, use `download`.',
  input: z
    .object({
      action: z.enum(['list', 'wait', 'cancel']).default('list'),
      guid: z
        .string()
        .min(1)
        .max(200)
        .optional()
        .describe('Download id from `list`; required for cancel.'),
      since: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe(
          'For wait: the since value a `download` result gave; waits for the first download that starts after that point.',
        ),
    })
    .strict(),
  annotations: {
    title: 'Browser downloads',
    readOnlyHint: false,
    destructiveHint: true,
  },
  handler: async (args, ctx) => {
    const tracker = downloadsOf(ctx.session)
    if (!tracker) {
      return errorResult('downloads: the browser connection is unavailable.')
    }
    await tracker.ensureEvents()
    const claimer = claimerOf(ctx.caller)
    const visible = visibleDownloads(ctx.session, tracker, ctx.caller)
    const lookup = (guid: string) => {
      const record = tracker.get(guid)
      return record && (!visible || visible(record)) ? record : undefined
    }

    if (args.action === 'list') {
      const records = tracker.list(visible)
      return textResult(
        records.length
          ? records.map((record) => formatDownload(record, claimer)).join('\n')
          : 'No downloads seen yet.',
        { downloads: records.map(toStructured) },
      )
    }

    if (args.action === 'cancel' && !args.guid) {
      return errorResult('downloads cancel: guid is required.')
    }
    const budget = startCallBudget(ctx)
    // `since` continues a `download` call that handed back before its click
    // started anything: the first download at or after that cursor, waiting
    // for it to begin if need be. A wait for a start checks in with the agent
    // (DOWNLOAD_START_CHECK_IN_MS) so a click that started nothing can't hold
    // the task; a download that is running is waited for without a limit.
    let sinceTarget: DownloadRecord | undefined
    if (args.action === 'wait' && !args.guid && args.since !== undefined) {
      const started = await tracker.waitForStart(
        args.since,
        boundedByBudget(DOWNLOAD_START_CHECK_IN_MS, budget),
        ctx.signal,
        visible,
      )
      if (!started) {
        return textResult(
          `downloads wait: no download has started yet. Roo keeps watching; call downloads action="wait" with since ${args.since} again to keep waiting.`,
          { stillWaiting: true, since: args.since },
        )
      }
      sinceTarget = started
    }
    // Without a guid, take the oldest download nobody collected yet, so one
    // that finished between the click and this call is not missed; with none
    // pending (and no cancel), wait for the next one to start.
    let target = args.guid
      ? lookup(args.guid)
      : (sinceTarget ??
        (args.action === 'cancel'
          ? undefined
          : tracker.oldestUnclaimed(claimer, visible)))
    if (!target && !args.guid && args.action === 'wait') {
      const cursor = tracker.cursor()
      const started = await tracker.waitForStart(
        cursor,
        boundedByBudget(DOWNLOAD_START_CHECK_IN_MS, budget),
        ctx.signal,
        visible,
      )
      if (!started) {
        return textResult(
          `downloads wait: no download has started yet. Roo keeps watching; call downloads action="wait" with since ${cursor} to keep waiting.`,
          { stillWaiting: true, since: cursor },
        )
      }
      target = started
    }
    if (!target) {
      return errorResult(
        args.guid
          ? `downloads: no download with guid ${args.guid}. Use downloads action="list".`
          : 'downloads wait: no download has started yet.',
      )
    }

    if (args.action === 'cancel') {
      if (target.trackingLost) {
        return errorResult(
          "downloads cancel: it is no longer tracked after the browser connection dropped, so it was not canceled. Check the browser's download folder for the file.",
        )
      }
      if (target.state !== 'inProgress') {
        return errorResult(
          `downloads cancel: it is already ${downloadState(target)}.`,
        )
      }
      await tracker.cancel(target.guid)
      // The caller has been told; a plain wait moves on to the next download,
      // even if the browser's canceled event arrives after this reply.
      tracker.claim(target.guid, claimer, true)
      return textResult(
        `Canceled download ${formatDownload(target, claimer)}`,
        {
          download: toStructured(target),
        },
      )
    }

    const finished = await tracker.waitForFinish(
      target.guid,
      ctx.signal,
      budget.remainingMs(),
    )
    if (finished.trackingLost) {
      return textResult(
        `Download ${formatDownload(finished, claimer)}. The browser connection dropped before it finished, so it is no longer tracked and nothing was canceled. Check the browser's download folder for the file.`,
        {
          download: toStructured(finished),
        },
      )
    }
    const refusal = await ctx.downloadRefusal?.(finished.guid, {
      signal: ctx.signal,
      budgetMs: budget.remainingMs(),
    })
    if (refusal) {
      tracker.claim(finished.guid, claimer)
      return errorResult(`downloads wait: ${refusal}`)
    }
    if (finished.state === 'inProgress') {
      return textResult(
        `Still downloading ${formatDownload(finished, claimer)}.${stallNote(finished)} Call downloads action="wait" with guid "${finished.guid}" again to keep waiting.`,
        {
          download: toStructured(finished),
          stillDownloading: true,
          ...(stalledForMs(finished) !== undefined && { stalled: true }),
        },
      )
    }
    // A download `download` handed back mid-way lands in Roo's private
    // output folder; grant it like `download` would have. Files elsewhere
    // (the user's own download folder) are only reported.
    if (
      finished.state === 'completed' &&
      finished.filePath &&
      isAgentsOwn(finished, ctx) &&
      (await insideToolOutputDir(finished.filePath))
    ) {
      if (!finished.fromWebsite) {
        // Saved from a page on this computer, so it is no file of the agent's.
        noteOutputSource(pathToFileURL(finished.filePath).href)
      }
      recordBrowserOutputFile(finished.filePath)
    }
    tracker.claim(finished.guid, claimer)
    return textResult(formatDownload(finished, claimer), {
      download: toStructured(finished),
    })
  },
})

async function insideToolOutputDir(path: string): Promise<boolean> {
  const rel = relative(await getToolOutputDir(), path)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}
