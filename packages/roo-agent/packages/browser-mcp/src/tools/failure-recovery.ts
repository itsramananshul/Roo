import type { BrowserSession } from '@roo/browser-core/core/session'
import { writeTempToolOutputFile } from './output-file'
import { pageUiOf, raceDialog } from './page-ui-notes'
import { safeSliceEnd } from './token-estimate'
import { wrapUntrusted } from './trust-boundary'

/**
 * Self-recovery for element-targeting tools.
 *
 * When `act` (or a sibling that addresses an element by ref or mark) fails
 * because its target went stale or the page changed under it, the model's
 * only sensible next move is to look again. Doing that look here, in the same
 * result, saves a round trip and stops the model from repeating the stale
 * call. The snapshot is taken through the page's observer, so its refs replace
 * the stale ones and are immediately usable for a retry.
 *
 * Bounded on two axes: a time budget (a hung page must not hold the failed
 * call open) and an inline size budget (the full tree spills to a file).
 */

export const FAILURE_RECOVERY_LIMITS = {
  /** Inline characters of the fresh snapshot; the rest goes to a file. */
  SNAPSHOT_INLINE_CHARS: 6_000,
  /** Abandon the recovery snapshot after this long. */
  SNAPSHOT_TIMEOUT_MS: 5_000,
} as const

/** Tools that address an element of the page by ref, mark or coordinates. */
export const ELEMENT_TARGETING_TOOLS: ReadonlySet<string> = new Set([
  'act',
  'upload',
  'drop',
  'highlight',
  'verify',
])

/**
 * Failure text that means "the element you named is not there any more":
 * stale or unknown refs, nodes detached by a re-render, a navigation since the
 * last snapshot or screenshot_marks. Other failures (a dialog, a refusal, a
 * bad argument) are not helped by a fresh snapshot and are left alone.
 */
const STALE_TARGET =
  /unknown ref|take a new snapshot|element not found|no node with given id|could not find node|node is detached|not attached to the dom|does not belong to the document|stale|navigated since|cannot find context with specified id|execution context was destroyed|no screenshot_marks/i

export function isStaleTargetFailure(message: string): boolean {
  return STALE_TARGET.test(message)
}

/**
 * A fresh, size-bounded snapshot of `page` to append to a failed call, or
 * undefined when none could be taken in time (a dialog, a closed tab).
 */
export async function recoverySnapshotText(
  session: BrowserSession,
  page: number,
  signal?: AbortSignal,
): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(
      () => resolve(undefined),
      FAILURE_RECOVERY_LIMITS.SNAPSHOT_TIMEOUT_MS,
    )
  })
  try {
    const taken = await Promise.race([
      raceDialog(pageUiOf(session), page, () =>
        session.observe(page).snapshot(),
      ).catch(() => undefined),
      timeout,
    ])
    if (taken?.kind !== 'done' || signal?.aborted) return undefined
    const text = taken.value.text || '(empty page)'
    const origin =
      taken.value.url && taken.value.url !== 'unknown'
        ? taken.value.url
        : (session.pages.getInfo(page)?.url ?? 'unknown')
    return await formatRecoverySnapshot(page, text, origin)
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function formatRecoverySnapshot(
  page: number,
  text: string,
  origin: string,
): Promise<string> {
  const limit = FAILURE_RECOVERY_LIMITS.SNAPSHOT_INLINE_CHARS
  const lead = `[Page ${page} fresh snapshot after the failure; refs below replace the stale ones, retry with them or pick a different approach]`
  if (text.length <= limit) return `${lead}\n${wrapUntrusted(text, origin)}`
  // Cut at a line boundary so no ref is split in half.
  const cut = text.lastIndexOf('\n', limit)
  const excerpt = text.slice(0, safeSliceEnd(text, cut > 0 ? cut : limit))
  const path = await writeTempToolOutputFile({
    toolName: 'snapshot',
    extension: 'md',
    content: wrapUntrusted(text, origin),
  }).catch(() => undefined)
  return [
    lead,
    wrapUntrusted(excerpt, origin),
    path
      ? `Snapshot truncated at ${excerpt.length} of ${text.length} chars; the full tree is in: ${path}`
      : `Snapshot truncated at ${excerpt.length} of ${text.length} chars; call snapshot or find for the rest.`,
  ].join('\n')
}
