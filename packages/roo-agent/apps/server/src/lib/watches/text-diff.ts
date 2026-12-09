/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Deterministic text comparison shared by page watches and scheduled-run
 * diffs. Both answer "what changed since last time" without a model call, so
 * everything here is a pure function over bounded strings: normalise, hash,
 * and produce a line-based unified diff whose size is capped before it is
 * persisted.
 */

import { createHash } from 'node:crypto'

/** Characters of text kept per stored snapshot (page content or run result). */
export const MAX_CONTENT_CHARS = 200_000

/** Characters of unified diff kept per stored diff. */
export const MAX_DIFF_CHARS = 20_000

/**
 * Upper bound on the LCS table (rows × columns) after the common prefix and
 * suffix are trimmed. Past it the changed middle is reported as a wholesale
 * replacement, which is still a correct diff, only a less minimal one. Keeps a
 * rewrite of a very long page from allocating hundreds of megabytes.
 */
const MAX_LCS_CELLS = 4_000_000

const CONTEXT_LINES = 3

/** Text cut to `max` characters, with a marker so a reader knows it was cut. */
export function capText(text: string, max: number = MAX_CONTENT_CHARS): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n… [truncated]`
}

/**
 * Collapses incidental whitespace so re-rendering the same content (different
 * indentation, blank lines, trailing spaces) is not reported as a change.
 */
export function normalizeText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v ]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n')
}

export function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

type Op = { kind: ' ' | '-' | '+'; line: string }

/** Edit script for the changed middle of two line arrays. */
function diffMiddle(a: string[], b: string[]): Op[] {
  const n = a.length
  const m = b.length
  if (n === 0) return b.map((line) => ({ kind: '+', line }))
  if (m === 0) return a.map((line) => ({ kind: '-', line }))
  if (n * m > MAX_LCS_CELLS) {
    return [
      ...a.map((line): Op => ({ kind: '-', line })),
      ...b.map((line): Op => ({ kind: '+', line })),
    ]
  }

  // lcs[i][j] = LCS length of a[i..] and b[j..], flattened row-major.
  const width = m + 1
  const lcs = new Uint32Array((n + 1) * width)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * width + j] =
        a[i] === b[j]
          ? lcs[(i + 1) * width + j + 1] + 1
          : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1])
    }
  }

  const ops: Op[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ kind: ' ', line: a[i] })
      i++
      j++
    } else if (lcs[(i + 1) * width + j] >= lcs[i * width + j + 1]) {
      ops.push({ kind: '-', line: a[i++] })
    } else {
      ops.push({ kind: '+', line: b[j++] })
    }
  }
  while (i < n) ops.push({ kind: '-', line: a[i++] })
  while (j < m) ops.push({ kind: '+', line: b[j++] })
  return ops
}

function lineOps(previous: string[], next: string[]): Op[] {
  let start = 0
  while (
    start < previous.length &&
    start < next.length &&
    previous[start] === next[start]
  ) {
    start++
  }
  let endA = previous.length
  let endB = next.length
  while (
    endA > start &&
    endB > start &&
    previous[endA - 1] === next[endB - 1]
  ) {
    endA--
    endB--
  }
  return [
    ...previous.slice(0, start).map((line): Op => ({ kind: ' ', line })),
    ...diffMiddle(previous.slice(start, endA), next.slice(start, endB)),
    ...previous.slice(endA).map((line): Op => ({ kind: ' ', line })),
  ]
}

function splitLines(text: string): string[] {
  return text.length === 0 ? [] : text.split('\n')
}

/**
 * Line-based unified diff of `previous` → `next` with three lines of context,
 * or an empty string when the two are identical. The output is capped at
 * `maxChars`, so callers can store it as-is.
 */
export function unifiedLineDiff(
  previous: string,
  next: string,
  options: { maxChars?: number; labels?: [string, string] } = {},
): string {
  if (previous === next) return ''
  const maxChars = options.maxChars ?? MAX_DIFF_CHARS
  const [fromLabel, toLabel] = options.labels ?? ['previous', 'current']
  const ops = lineOps(splitLines(previous), splitLines(next))

  // Old/new line numbers (1-based) at each op, for hunk headers.
  const oldNo: number[] = []
  const newNo: number[] = []
  let o = 1
  let w = 1
  for (const op of ops) {
    oldNo.push(o)
    newNo.push(w)
    if (op.kind !== '+') o++
    if (op.kind !== '-') w++
  }

  const changed = ops
    .map((op, index) => (op.kind === ' ' ? -1 : index))
    .filter((index) => index >= 0)
  if (changed.length === 0) return ''

  // Group changes whose context windows touch into one hunk.
  const hunks: Array<[number, number]> = []
  for (const index of changed) {
    const from = Math.max(0, index - CONTEXT_LINES)
    const to = Math.min(ops.length - 1, index + CONTEXT_LINES)
    const last = hunks.at(-1)
    if (last && from <= last[1] + 1) last[1] = to
    else hunks.push([from, to])
  }

  const out: string[] = [`--- ${fromLabel}`, `+++ ${toLabel}`]
  for (const [from, to] of hunks) {
    const slice = ops.slice(from, to + 1)
    const oldCount = slice.filter((op) => op.kind !== '+').length
    const newCount = slice.filter((op) => op.kind !== '-').length
    out.push(
      `@@ -${oldCount === 0 ? oldNo[from] - 1 : oldNo[from]},${oldCount} +${newCount === 0 ? newNo[from] - 1 : newNo[from]},${newCount} @@`,
    )
    for (const op of slice) out.push(`${op.kind}${op.line}`)
  }

  const diff = out.join('\n')
  if (diff.length <= maxChars) return diff
  // Cut on a line boundary so the last line shown is whole.
  const cut = diff.lastIndexOf('\n', maxChars)
  return `${diff.slice(0, cut > 0 ? cut : maxChars)}\n… [diff truncated]`
}

/** Counts of added and removed lines in a unified diff produced above. */
export function diffStats(diff: string): { added: number; removed: number } {
  let added = 0
  let removed = 0
  // Skips only the two file headers; a removed "-- x" line also starts "---".
  for (const line of diff.split('\n').slice(2)) {
    if (line.startsWith('+')) added++
    else if (line.startsWith('-')) removed++
  }
  return { added, removed }
}
