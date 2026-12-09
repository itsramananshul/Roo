import { z } from 'zod/v4'
import {
  type DownloadRecord,
  downloadsOf,
  formatDownload,
} from './downloads-tracker'
import { defineTool, errorResult, textResult } from './framework'

function toStructured(record: DownloadRecord) {
  return {
    guid: record.guid,
    filename: record.suggestedFilename,
    url: record.url,
    state: record.state,
    receivedBytes: record.receivedBytes,
    totalBytes: record.totalBytes,
    ...(record.filePath && { path: record.filePath }),
  }
}

/**
 * `downloads`: downloads the browser has started since the agent began
 * watching (any tab, including ones the user started), with wait and cancel.
 * Bookkeeping lives in downloads-tracker.ts.
 */
export const downloads = defineTool({
  name: 'downloads',
  description:
    'Track browser downloads, including ones a page started on its own or the user started. `list` shows recent downloads (newest first) with state and saved path. `wait` blocks until a download finishes (the newest in-progress one unless guid is given) and returns its path; there is no time limit, the user can stop it. `cancel` stops an in-progress download; cancel only downloads the agent started or the user asked to stop. Downloads started before the agent first used a page tool are not listed. To click something and save the file in one step, use `download`.',
  input: z
    .object({
      action: z.enum(['list', 'wait', 'cancel']).default('list'),
      guid: z
        .string()
        .min(1)
        .max(200)
        .optional()
        .describe('Download id from `list`; required for cancel.'),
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

    if (args.action === 'list') {
      const records = tracker.list()
      return textResult(
        records.length
          ? records.map(formatDownload).join('\n')
          : 'No downloads seen yet.',
        { downloads: records.map(toStructured) },
      )
    }

    if (args.action === 'cancel' && !args.guid) {
      return errorResult('downloads cancel: guid is required.')
    }
    // Without a guid, wait for the newest unfinished download, or report the
    // newest one when everything has already finished.
    const recent = tracker.list()
    const target = args.guid
      ? tracker.get(args.guid)
      : (recent.find((record) => record.state === 'inProgress') ?? recent[0])
    if (!target) {
      return errorResult(
        args.guid
          ? `downloads: no download with guid ${args.guid}. Use downloads action="list".`
          : 'downloads wait: no download has started yet.',
      )
    }

    if (args.action === 'cancel') {
      if (target.state !== 'inProgress') {
        return errorResult(`downloads cancel: it is already ${target.state}.`)
      }
      await tracker.cancel(target.guid)
      return textResult(`Canceled download ${formatDownload(target)}`, {
        download: toStructured(target),
      })
    }

    const finished = await tracker.waitForFinish(target.guid, ctx.signal)
    return textResult(formatDownload(finished), {
      download: toStructured(finished),
    })
  },
})
