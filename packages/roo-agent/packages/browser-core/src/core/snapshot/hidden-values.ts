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

export function isHiddenValue(
  value: string,
  now = Date.now(),
  splitDigits = false,
): boolean {
  const compact = compactValue(value)
  for (const [hiddenValue, until] of hidden) {
    if (until <= now) {
      hidden.delete(hiddenValue)
      continue
    }
    if (value === hiddenValue) return true
    const hiddenCompact = compactValue(hiddenValue)
    if (compact && compact === hiddenCompact) return true
    // A code split across text fields shows one or a few digits in each.
    if (
      splitDigits &&
      digitsOnly(compact) &&
      digitsOnly(hiddenCompact) &&
      hiddenCompact.length >= 4 &&
      compact.length < hiddenCompact.length &&
      hiddenCompact.includes(compact)
    ) {
      return true
    }
  }
  return false
}

function compactValue(value: string): string {
  return value.replace(/[^0-9a-z]/gi, '')
}

function digitsOnly(value: string): boolean {
  return /^\d+$/.test(value)
}
