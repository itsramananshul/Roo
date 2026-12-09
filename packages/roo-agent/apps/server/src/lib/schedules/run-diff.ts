/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * "What changed since the last run" for scheduled jobs.
 *
 * When the extension stores a run as completed, the run route diffs its answer
 * against the job's previous completed run and stores the bounded unified diff
 * in `diff_from_previous`. A job that reports the same thing every morning
 * then shows an empty diff, and one whose answer moved shows exactly which
 * lines did.
 */

import { capText, normalizeText, unifiedLineDiff } from '../watches/text-diff'

type RunText = { finalResult?: string | null; result?: string | null }

/** The text a run is compared on: the final answer, else the whole result. */
export function runResultText(run: RunText): string | null {
  const text = run.finalResult?.trim() || run.result?.trim()
  return text ? text : null
}

/**
 * Diff of `current` against `previous`, '' when nothing changed, or null when
 * there is nothing to compare (no previous completed run, or no text on either
 * side), so the UI can tell "unchanged" apart from "no baseline".
 */
export function computeRunDiff(
  previous: RunText | null,
  current: RunText,
): string | null {
  if (!previous) return null
  const before = runResultText(previous)
  const after = runResultText(current)
  if (before === null || after === null) return null
  return unifiedLineDiff(
    capText(normalizeText(before)),
    capText(normalizeText(after)),
    { labels: ['previous run', 'this run'] },
  )
}
