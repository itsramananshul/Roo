/**
 * Values that must not reach the model through snapshots: a one-time code
 * Roo typed into a page for the user (totp_fill). Snapshot and diff text
 * show such a field's value as HIDDEN_VALUE_TEXT instead.
 *
 * Matching is by value, process-wide, for a bounded time: the field is often
 * re-rendered (new node ids) before the form is submitted.
 */

export const HIDDEN_VALUE_TEXT = '[hidden one-time code]'

const DEFAULT_HIDE_MS = 10 * 60_000
const MAX_HIDDEN = 64

const hidden = new Map<string, number>()

/** Hides `value` from snapshots until `ttlMs` from now. */
export function hideValueInSnapshots(
  value: string,
  ttlMs = DEFAULT_HIDE_MS,
  now = Date.now(),
): void {
  if (!value) return
  hidden.set(value, now + ttlMs)
  if (hidden.size > MAX_HIDDEN) {
    const oldest = hidden.keys().next().value
    if (oldest !== undefined) hidden.delete(oldest)
  }
}

export function isHiddenValue(value: string, now = Date.now()): boolean {
  const until = hidden.get(value)
  if (until === undefined) return false
  if (until > now) return true
  hidden.delete(value)
  return false
}
