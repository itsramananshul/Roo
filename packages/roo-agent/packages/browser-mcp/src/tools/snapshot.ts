import type { SnapshotResult } from '@roo/browser-core/core/observer/observer'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { z } from 'zod/v4'
import { pageAttentionNotes } from './challenge'
import { collectControlHints } from './control-hints'
import { defineTool, textResult } from './framework'
import { formatDialogNote, pageUiOf, raceDialog } from './page-ui-notes'
import { annotateControlHints, formatSnapshotResult } from './snapshot-format'

export const snapshot = defineTool({
  name: 'snapshot',
  description:
    'Capture the page as an indented accessibility tree. Each actionable element carries a stable [ref=eN] you pass to `act`. Icon-only or same-named controls add [hint="icon:<icon>; in:<row text>"]. Iframe content is stitched in inline. Re-snapshot after navigation or large changes (refs are invalidated). This is the start of the loop: snapshot -> act -> (reads back a diff).',
  input: z
    .object({
      page: z.number().int().describe('Page id from `tabs` or `navigate`.'),
    })
    .strict(),
  annotations: { title: 'Snapshot accessibility tree', readOnlyHint: true },
  handler: async (args, ctx) => {
    // A JavaScript dialog freezes the page, so the AX tree cannot be read
    // until it is answered; report the dialog instead of hanging.
    const taken = await raceDialog(pageUiOf(ctx.session), args.page, () =>
      ctx.session.observe(args.page).snapshot(),
    )
    if (taken.kind === 'dialog') {
      return textResult(
        `${formatDialogNote(taken.dialog)} No snapshot until it is answered.`,
        {
          page: args.page,
          dialog: { type: taken.dialog.type, message: taken.dialog.message },
        },
      )
    }
    const text = await withControlHints(ctx.session, args.page, taken.value)
    const origin =
      taken.value.url && taken.value.url !== 'unknown'
        ? taken.value.url
        : (ctx.session.pages.getInfo(args.page)?.url ?? 'unknown')
    const formatted = await formatSnapshotResult(text, origin)
    const attention = await pageAttentionNotes(
      ctx.session,
      args.page,
      origin,
      ctx.caller?.id,
    )
    return textResult(
      attention.notes.length
        ? `${attention.notes.join('\n')}\n\n${formatted.text}`
        : formatted.text,
      {
        page: args.page,
        ...formatted.structured,
        ...(attention.challenge && { challenge: attention.challenge }),
      },
    )
  },
})

/**
 * Snapshot text with `[hint="icon:…; in:…"]` on icon-only and duplicate-named
 * controls. A dialog that opens while hints are read leaves the plain text.
 */
async function withControlHints(
  session: BrowserSession,
  page: number,
  captured: SnapshotResult,
): Promise<string> {
  const hints = await raceDialog(pageUiOf(session), page, () =>
    collectControlHints(session.observe(page), captured),
  ).catch(() => undefined)
  if (hints?.kind !== 'done') return captured.text
  const text = new Map(
    [...hints.value].map(([ref, { hint }]) => [ref, hint] as const),
  )
  return annotateControlHints(captured.text, text)
}
