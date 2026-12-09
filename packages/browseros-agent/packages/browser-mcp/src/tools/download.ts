import { mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { TIMEOUTS } from '@browseros/shared/constants/timeouts'
import { z } from 'zod/v4'
import { getToolOutputDir } from '../tool-output-dir'
import { downloadsOf } from './downloads-tracker'
import { defineTool, errorResult, textResult } from './framework'
import { recordBrowserOutputFile } from './output-file'

export const download = defineTool({
  name: 'download',
  description:
    'Click an element (by ref from the last snapshot) to trigger a file download, and save it to a BrowserOS output file. Waits until the download finishes, however long it takes. Returns the saved path and filename. For downloads started some other way, use `downloads`.',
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
    // A fresh subdir avoids Chromium filename uniquifying on repeated downloads.
    const dir = await mkdtemp(join(await getToolOutputDir(), 'download-'))

    // Browser.setDownloadBehavior is browser-wide, so the private folder is
    // only in force between the click and the moment the download is done.
    await tracker.captureInto(dir)
    let finished: Awaited<ReturnType<typeof tracker.waitForFinish>>
    try {
      const cursor = tracker.cursor()
      await ctx.session.input(args.page).click(args.ref)
      // The grace only decides when to hand control back if this click has
      // not started a download yet; nothing is cancelled. Once a download has
      // begun there is no time limit.
      const started = await tracker.waitForStart(
        cursor,
        TIMEOUTS.DOWNLOAD,
        ctx.signal,
      )
      if (!started) {
        return textResult(
          `download: no download has started ${TIMEOUTS.DOWNLOAD / 1000}s after clicking ${args.ref}. If the site is still preparing the file, it will still download (to the browser's usual download folder) once ready; \`downloads\` lists it. Otherwise snapshot the page to see what happened.`,
          { page: args.page, ref: args.ref, started: false },
        )
      }
      finished = await tracker.waitForFinish(started.guid, ctx.signal)
    } finally {
      await tracker.restoreDefault().catch(() => {})
    }
    if (finished.state === 'canceled') {
      return errorResult('download: the download was canceled.')
    }

    const suggestedFilename = finished.suggestedFilename
    const path = finished.filePath ?? join(dir, suggestedFilename)
    recordBrowserOutputFile(path)
    return textResult(`Downloaded "${suggestedFilename}" to: ${path}`, {
      page: args.page,
      ref: args.ref,
      path,
      filename: suggestedFilename,
    })
  },
})
