import { actingOnPage } from '@roo/browser-core/core/actor'
import { assertFolderUploadListed } from '@roo/browser-core/core/input/fill-target'
import type {
  FileChooserRequest,
  PageUiTracker,
} from '@roo/browser-core/core/page-ui'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { z } from 'zod/v4'
import { defineTool, errorResult, textResult } from './framework'
import {
  formatDialogNote,
  formatFileChooserNote,
  pageUiOf,
  raceDialog,
} from './page-ui-notes'
import { misplacedFolder, missingUploadFiles } from './upload'
import { requestedUploadFiles } from './upload-files'

/**
 * `file_chooser`: answers file pickers that custom upload buttons open.
 *
 * Page.setInterceptFileChooserDialog keeps Chromium from showing its native
 * picker and reports Page.fileChooserOpened (with the <input>'s
 * backendNodeId) instead; the files are then set with DOM.setFileInputFiles,
 * which fires the page's input/change events. Interception is armed only
 * around an agent action (here, or act clicks) so the user's own clicks keep
 * the normal picker. Which files may be sent follows the `upload` tool
 * exactly (requestedUploadFiles).
 */

/** How long after the click the chooser event may still arrive. */
const CHOOSER_SETTLE_MS = 2_000

export const file_chooser = defineTool({
  name: 'file_chooser',
  description:
    'Pick files in a file chooser that a page opens, e.g. a custom "Upload" or "Attach" button that is not itself an <input type=file> (for those, `upload` with the input\'s ref also works). `open` clicks ref and answers the chooser it opens with file/files in one step. When an act click already opened a chooser (act says so), use `choose` with file/files, or `cancel`. `arm` makes the next chooser on the page wait for `choose` instead of showing the native picker. Send only files the user asked to upload to this site.',
  input: z
    .object({
      action: z.enum(['open', 'choose', 'cancel', 'arm', 'status']),
      page: z.number().int().describe('Page id from `tabs`.'),
      ref: z
        .string()
        .optional()
        .describe('For open: ref of the button that opens the chooser.'),
      file: z.string().optional().describe('Single local file path.'),
      files: z
        .array(z.string())
        .max(100)
        .optional()
        .describe('Local file paths.'),
    })
    .strict(),
  annotations: {
    title: 'Answer file chooser',
    readOnlyHint: false,
    destructiveHint: true,
  },
  handler: async (args, ctx) => {
    const tracker = pageUiOf(ctx.session)
    if (!tracker) {
      return errorResult(
        'file_chooser: browser UI tracking is unavailable on this connection.',
      )
    }
    const files = requestedUploadFiles(args)
    const needsFiles = args.action === 'open' || args.action === 'choose'
    if (needsFiles && files.length === 0) {
      return errorResult(
        `file_chooser ${args.action}: provide file or files[].`,
      )
    }
    if (!needsFiles && files.length > 0) {
      return errorResult(
        `file_chooser ${args.action}: file/files only apply to open and choose.`,
      )
    }
    const missing = await missingUploadFiles(files)
    if (missing) return errorResult(`file_chooser ${args.action}: ${missing}`)

    switch (args.action) {
      case 'status': {
        const pending = tracker.pendingFileChooser(args.page)
        return textResult(
          pending
            ? formatFileChooserNote(pending)
            : `No file chooser is waiting on page ${args.page}${tracker.isChooserArmed(args.page) ? ' (armed: the next one will wait for choose)' : ''}.`,
          {
            page: args.page,
            armed: tracker.isChooserArmed(args.page),
            ...(pending && { mode: pending.mode }),
          },
        )
      }
      case 'arm': {
        await setIntercept(ctx.session, tracker, args.page, true)
        return textResult(
          `Armed: the next file chooser on page ${args.page} will wait for file_chooser choose instead of opening the native picker. Trigger it with act.`,
          { page: args.page, armed: true },
        )
      }
      case 'cancel': {
        const pending = await closeChooser(ctx.session, tracker, args.page)
        return textResult(
          pending
            ? `Canceled the file chooser on page ${args.page}.`
            : `No file chooser was waiting on page ${args.page}; interception is off.`,
          { page: args.page, canceled: Boolean(pending) },
        )
      }
      case 'choose': {
        const pending = tracker.pendingFileChooser(args.page)
        if (!pending) {
          return errorResult(
            `file_chooser choose: no file chooser is waiting on page ${args.page}. Use action="open" with the button's ref.`,
          )
        }
        return await answer(ctx.session, tracker, pending, files)
      }
      case 'open': {
        if (!args.ref) return errorResult('file_chooser open: ref is required.')
        const ref = args.ref
        tracker.takeFileChooser(args.page)
        await setIntercept(ctx.session, tracker, args.page, true)
        let unsubscribe = () => {}
        const opened = new Promise<FileChooserRequest>((resolve) => {
          unsubscribe = tracker.onFileChooser(args.page, resolve)
        })
        try {
          const clicked = await raceDialog(tracker, args.page, () =>
            ctx.session.input(args.page).click(ref),
          )
          if (clicked.kind === 'dialog') {
            // The renderer is frozen behind the dialog; disarming completes
            // after it is answered, so do not wait for it here.
            void setIntercept(ctx.session, tracker, args.page, false).catch(
              () => {},
            )
            tracker.setChooserArmed(args.page, false)
            return errorResult(
              `file_chooser open: ${formatDialogNote(clicked.dialog)}`,
            )
          }
          const request =
            tracker.pendingFileChooser(args.page) ??
            (await Promise.race([opened, delay(CHOOSER_SETTLE_MS)]))
          if (!request) {
            await setIntercept(ctx.session, tracker, args.page, false)
            return errorResult(
              `file_chooser open: clicking ${ref} did not open a file chooser. If the page shows an <input type=file>, use upload with its ref; otherwise snapshot and find the right button.`,
            )
          }
          try {
            return await answer(ctx.session, tracker, request, files)
          } catch (error) {
            // The user can say no only now, when it is known which website the
            // chooser belongs to. Leave nothing waiting that this call opened:
            // the user's own next click must get the normal picker.
            await closeChooser(ctx.session, tracker, args.page)
            throw error
          }
        } catch (error) {
          await disarmIfArmed(ctx.session, tracker, args.page).catch(() => {})
          throw error
        } finally {
          unsubscribe()
        }
      }
    }
  },
})

async function answer(
  session: BrowserSession,
  tracker: PageUiTracker,
  request: FileChooserRequest,
  files: string[],
) {
  if (request.mode === 'selectSingle' && files.length > 1) {
    return await closeIfArmed(
      session,
      tracker,
      request.pageId,
      errorResult(
        'file_chooser: this chooser accepts one file; pass a single file.',
      ),
    )
  }
  if (request.backendNodeId === undefined) {
    tracker.takeFileChooser(request.pageId)
    await setIntercept(session, tracker, request.pageId, false)
    return errorResult(
      'file_chooser: this picker was not opened by a file input (likely the File System Access API), which the browser cannot fill in for the agent. Ask the user to pick the file themselves.',
    )
  }
  const { backendNodeId } = request
  const pageSession = await sessionOf(session, request)
  const misplaced = await misplacedFolder(files, async () => ({
    session: pageSession,
    backendNodeId,
  }))
  if (misplaced) {
    return await closeIfArmed(
      session,
      tracker,
      request.pageId,
      errorResult(`file_chooser: ${misplaced}`),
    )
  }
  // The browser takes files for a field whose page is gone and drops them.
  const field = await pageSession.DOM.resolveNode({ backendNodeId }).catch(
    () => undefined,
  )
  if (!field) {
    await closeChooser(session, tracker, request.pageId)
    return errorResult(
      'file_chooser: nothing was sent, because the page or frame that opened this chooser has moved on. Take a new snapshot, then open it again.',
    )
  }
  try {
    await pageSession.DOM.setFileInputFiles({ files, backendNodeId })
    await assertFolderUploadListed(pageSession, backendNodeId)
  } catch (error) {
    await disarmIfArmed(session, tracker, request.pageId)
    throw error
  }
  tracker.takeFileChooser(request.pageId)
  await setIntercept(session, tracker, request.pageId, false)
  return textResult(
    `Chose ${files.length} file(s) in the file chooser on page ${request.pageId}.`,
    { page: request.pageId, files, chosen: files.length },
  )
}

/** Closes a waiting chooser and turns interception off when this tool armed it. */
async function disarmIfArmed(
  session: BrowserSession,
  tracker: PageUiTracker,
  pageId: number,
): Promise<void> {
  if (tracker.isChooserArmed(pageId)) {
    await closeChooser(session, tracker, pageId)
  }
}

async function closeIfArmed(
  session: BrowserSession,
  tracker: PageUiTracker,
  pageId: number,
  result: ReturnType<typeof errorResult>,
) {
  await disarmIfArmed(session, tracker, pageId)
  return result
}

/** Closes the chooser that waits on a page, if any, and stops intercepting. */
async function closeChooser(
  session: BrowserSession,
  tracker: PageUiTracker,
  pageId: number,
): Promise<FileChooserRequest | undefined> {
  const pending = tracker.takeFileChooser(pageId)
  if (pending?.backendNodeId !== undefined) {
    await dispatchCancel(session, pending)
  }
  await setIntercept(session, tracker, pageId, false)
  return pending
}

/** Gives the page's file buttons back to the browser, when they were held. */
export async function stopFileChooser(
  session: BrowserSession,
  pageId: number,
): Promise<void> {
  const tracker = pageUiOf(session)
  if (!tracker) return
  if (tracker.isChooserArmed(pageId) || tracker.pendingFileChooser(pageId)) {
    await closeChooser(session, tracker, pageId)
  }
}

/** The session that owns a chooser: its cross-site frame's when it has one. */
async function sessionOf(
  session: BrowserSession,
  request: FileChooserRequest,
): Promise<ProtocolApi> {
  if (request.frameSession === undefined) {
    return (await session.pages.getSession(request.pageId)).session
  }
  const frameSession = await session
    .observe(request.pageId)
    .frameSessionById(request.frameSession)
  if (!frameSession) {
    throw new Error(
      'file_chooser: the frame that opened this chooser has moved on. Take a new snapshot, then open it again.',
    )
  }
  return frameSession
}

function isDetachedSessionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return (
    message.includes('No session with given id') ||
    message.includes('Session with given id not found') ||
    message.includes('No target with given id') ||
    message.includes('Target closed')
  )
}

/** Turns native-picker interception on or off for one page and its frames. */
export async function setIntercept(
  session: BrowserSession,
  tracker: PageUiTracker,
  pageId: number,
  enabled: boolean,
): Promise<void> {
  const { session: pageSession } = await session.pages.getSession(pageId)
  const observer = session.observe(pageId)
  // Record the intent first so PageUiTracker arms (or leaves alone) a frame
  // that attaches while these commands are on their way.
  tracker.setChooserArmed(pageId, enabled)
  const ownSessions = async () => {
    const frameIds = await observer.ownFrameIds()
    return frameIds
      .map((frameId) => observer.ownFrameSession(frameId))
      .filter((each): each is ProtocolApi => each !== undefined)
  }
  const apply = (targets: ProtocolApi[], on: boolean) =>
    Promise.allSettled(
      targets.map((each) =>
        each.Page.setInterceptFileChooserDialog({ enabled: on }),
      ),
    )
  const results = await apply([pageSession, ...(await ownSessions())], enabled)
  const failed = results.find(
    (result): result is PromiseRejectedResult =>
      result.status === 'rejected' && !isDetachedSessionError(result.reason),
  )
  if (!failed) return
  if (enabled) {
    tracker.setChooserArmed(pageId, false)
    await apply([pageSession, ...(await ownSessions())], false)
  }
  throw failed.reason
}

/** Mirrors a user closing the picker: the input fires `cancel`, files unchanged. */
async function dispatchCancel(
  session: BrowserSession,
  request: FileChooserRequest,
): Promise<void> {
  try {
    const { backendNodeId } = request
    if (backendNodeId === undefined) return
    const pageSession = await sessionOf(session, request)
    const { object } = await pageSession.DOM.resolveNode({ backendNodeId })
    const { objectId } = object
    if (!objectId) return
    await actingOnPage(() =>
      pageSession.Runtime.callFunctionOn({
        objectId,
        functionDeclaration:
          "function(){this.dispatchEvent(new Event('cancel',{bubbles:true}))}",
      }),
    )
  } catch {
    // The input may be gone already; cancel is best effort.
  }
}

function delay(ms: number): Promise<undefined> {
  return new Promise((resolve) => setTimeout(() => resolve(undefined), ms))
}
