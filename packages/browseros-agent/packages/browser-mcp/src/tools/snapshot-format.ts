import { writeTempToolOutputFile } from './output-file'
import {
  estimateTextTokens,
  sliceTextByEstimatedTokens,
} from './token-estimate'
import { wrapUntrusted } from './trust-boundary'

const LARGE_SNAPSHOT_TOKEN_THRESHOLD = 15_000
const MAX_INLINE_EXCERPT_TOKENS = 5_000

export interface FormattedSnapshot {
  text: string
  structured?: Record<string, unknown>
}

/** `- role "name"` head of a snapshot line; the name is JSON-quoted page text. */
const LINE_HEAD = /^(\s*- \S+(?: "(?:[^"\\]|\\.)*")?)(.*)$/
const REF_TOKEN = /\[ref=(e\d+)\]( \[cursor=pointer\])?/

/**
 * Adds ` [hint="icon:search; in:Red kettle"]` after the ref of each control
 * in `hints` (ref → hint text). The hint sits before any `: "value"` suffix so
 * value parsing, which anchors at the line end, is unaffected. Lines without
 * a hinted ref are left byte-for-byte unchanged.
 */
export function annotateControlHints(
  snapshot: string,
  hints: ReadonlyMap<string, string>,
): string {
  if (hints.size === 0) return snapshot
  return snapshot
    .split('\n')
    .map((line) => {
      // Search only after the quoted name: a page can name a control
      // "[ref=e3]", and that text must not receive another control's hint.
      const head = LINE_HEAD.exec(line)
      if (!head) return line
      const rest = (head[2] ?? '').replace(REF_TOKEN, (token, ref: string) => {
        const hint = hints.get(ref)
        // Row text is page-controlled: brackets become parentheses so it can
        // never read as a `[ref=eN]` or state token of its own.
        const safe = hint?.replace(/\[/g, '(').replace(/\]/g, ')')
        return safe ? `${token} [hint=${JSON.stringify(safe)}]` : token
      })
      return `${head[1]}${rest}`
    })
    .join('\n')
}

/** Formats page snapshots for direct tools and automatic post-action readback. */
export async function formatSnapshotResult(
  snapshot: string,
  origin: string,
): Promise<FormattedSnapshot> {
  const snapshotText = snapshot || '(empty page)'
  const wrappedSnapshot = wrapUntrusted(snapshotText, origin)
  const contentLength = wrappedSnapshot.length
  const tokenEstimate = estimateTextTokens(wrappedSnapshot)

  if (tokenEstimate > LARGE_SNAPSHOT_TOKEN_THRESHOLD) {
    const excerpt = sliceTextByEstimatedTokens(
      snapshotText,
      MAX_INLINE_EXCERPT_TOKENS,
    )
    try {
      const path = await writeTempToolOutputFile({
        toolName: 'snapshot',
        extension: 'md',
        content: wrappedSnapshot,
      })

      return {
        text: [
          `Large snapshot (${tokenEstimate} estimated tokens, ${contentLength} chars) saved to: ${path}`,
          'Read the file for the full snapshot and refs.',
          `Showing the first ${MAX_INLINE_EXCERPT_TOKENS} estimated tokens inline:`,
          wrapUntrusted(excerpt, origin),
        ].join('\n'),
        structured: {
          path,
          contentLength,
          tokenEstimate,
          writtenToFile: true,
        },
      }
    } catch (error) {
      const saveError = error instanceof Error ? error.message : String(error)
      return {
        text: [
          `Large snapshot (${tokenEstimate} estimated tokens, ${contentLength} chars) could not be saved to a BrowserOS output file: ${saveError}`,
          `Showing the first ${MAX_INLINE_EXCERPT_TOKENS} estimated tokens instead:`,
          wrapUntrusted(excerpt, origin),
        ].join('\n'),
        structured: {
          contentLength,
          tokenEstimate,
          writtenToFile: false,
          outputWriteFailed: true,
          error: saveError,
        },
      }
    }
  }

  return {
    text: wrappedSnapshot,
    structured: { contentLength, tokenEstimate, writtenToFile: false },
  }
}
