/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * One check of one page watch: read the page, normalise and hash its text,
 * diff it against the stored snapshot and record the outcome.
 *
 * Both the minute runner and POST /watches/:id/check-now call checkWatch. A
 * module-level in-flight map makes a second request for a watch that is
 * already being checked share the first one's result, so the two callers never
 * open two tabs for the same page or race each other's snapshot write.
 */

import type { BrowserSession } from '@roo/browser-core/core/session'
import type { PageWatchCheckRow, PageWatchRow } from '../db/schema'
import { BrowserUnavailableError, readPageText } from './page-text'
import { capText, hashText, normalizeText, unifiedLineDiff } from './text-diff'
import type { PageWatchCheckOutcome, PageWatchStore } from './watch-store'

export interface CheckWatchDeps {
  store: PageWatchStore
  browserSession?: BrowserSession | null
  /** Injectable for tests; defaults to readPageText. */
  readText?: (watch: PageWatchRow) => Promise<string>
  now?: () => number
  /** Ends a read still going (the runner stopping). */
  signal?: AbortSignal
}

export interface CheckWatchResult {
  outcome: PageWatchCheckOutcome
  /** The history row written, or null when the check was not worth keeping. */
  check: PageWatchCheckRow | null
  /** The watch was deleted or paused after the caller listed it. */
  skipped?: boolean
}

const inFlight = new Map<string, Promise<CheckWatchResult>>()

/** True when an enabled watch has never been checked or its interval passed. */
export function isWatchDue(
  watch: Pick<PageWatchRow, 'enabled' | 'lastCheckedAt' | 'intervalMinutes'>,
  now: number,
  earlyByMs = 0,
): boolean {
  if (!watch.enabled) return false
  if (watch.lastCheckedAt == null) return true
  // A check in the future means the clock was set back since; waiting for that
  // time to come round again could pause the watch for days.
  if (watch.lastCheckedAt > now) return true
  return now - watch.lastCheckedAt >= watch.intervalMinutes * 60_000 - earlyByMs
}

/** Due watches, the longest-waiting first so none is starved. */
export function selectDueWatches<
  T extends Pick<PageWatchRow, 'enabled' | 'lastCheckedAt' | 'intervalMinutes'>,
>(watches: readonly T[], now: number, earlyByMs = 0): T[] {
  return watches
    .filter((watch) => isWatchDue(watch, now, earlyByMs))
    .sort((a, b) => (a.lastCheckedAt ?? 0) - (b.lastCheckedAt ?? 0))
}

function snapshotOf(rawText: string) {
  // Capped before hashing so the stored snapshot is exactly what was hashed
  // and the next diff compares like with like.
  const content = capText(normalizeText(rawText))
  return { content, contentHash: hashText(content) }
}

/** Whether at least half the lines of each text are also in the other. */
export function sharesMostLines(before: string | null, now: string): boolean {
  if (!before) return false
  const old = new Set(before.split('\n').filter(Boolean))
  const current = new Set(now.split('\n').filter(Boolean))
  let shared = 0
  for (const line of current) if (old.has(line)) shared++
  return shared > 0 && shared * 2 >= Math.max(old.size, current.size)
}

/**
 * Compares freshly read text with the watch's stored snapshot. Pure, so the
 * change rules (baseline, unchanged, changed) are testable without a page.
 */
export function compareSnapshot(
  previous: Pick<PageWatchRow, 'lastContent' | 'lastContentHash'>,
  rawText: string,
  checkedAt: number,
): Extract<PageWatchCheckOutcome, { ok: true }> {
  const { content, contentHash } = snapshotOf(rawText)
  if (previous.lastContentHash === null) {
    return {
      ok: true,
      checkedAt,
      content,
      contentHash,
      changed: false,
      diff: null,
    }
  }
  if (previous.lastContentHash === contentHash) {
    return {
      ok: true,
      checkedAt,
      content,
      contentHash,
      changed: false,
      diff: null,
    }
  }
  const diff = unifiedLineDiff(previous.lastContent ?? '', content)
  return { ok: true, checkedAt, content, contentHash, changed: true, diff }
}

async function runCheck(
  listed: PageWatchRow,
  deps: CheckWatchDeps,
): Promise<CheckWatchResult> {
  const now = deps.now ?? Date.now
  let watch = listed
  // A list taken at the start of the pass can be old by the time this watch is
  // reached: Check now may have saved its change, or it may have been paused.
  if (typeof deps.store.get === 'function') {
    const stored = await deps.store.get(listed.id)
    if (!stored) {
      return {
        outcome: { ok: false, checkedAt: now(), error: 'Unknown watch' },
        check: null,
        skipped: true,
      }
    }
    if (listed.enabled && !stored.enabled) {
      return {
        outcome: {
          ok: true,
          checkedAt: now(),
          content: stored.lastContent ?? '',
          contentHash: stored.lastContentHash ?? '',
          changed: false,
          diff: null,
        },
        check: null,
        skipped: true,
      }
    }
    watch = stored
  }
  const readText =
    deps.readText ??
    (async (target: PageWatchRow) =>
      (
        await readPageText({
          url: target.url,
          selector: target.selector,
          browserSession: deps.browserSession,
          signal: deps.signal,
          isUnchanged: (text) =>
            snapshotOf(text).contentHash === target.lastContentHash,
          isSamePage: (text) =>
            sharesMostLines(target.lastContent, snapshotOf(text).content),
        })
      ).text)

  let outcome: PageWatchCheckOutcome
  try {
    const text = await readText(watch)
    outcome = compareSnapshot(watch, text, now())
  } catch (error) {
    outcome = {
      ok: false,
      checkedAt: now(),
      error: error instanceof Error ? error.message : String(error),
    }
    // The runner stopped (server shutdown) or the browser had no window to read
    // in: the page did not fail, so leave the watch as it was. It stays due and
    // is checked again on the next start or tick.
    if (deps.signal?.aborted || error instanceof BrowserUnavailableError) {
      return { outcome, check: null }
    }
  }
  const check = await deps.store.recordCheck(listed.id, outcome)
  return { outcome, check }
}

export function checkWatch(
  watch: PageWatchRow,
  deps: CheckWatchDeps,
): Promise<CheckWatchResult> {
  const pending = inFlight.get(watch.id)
  if (pending) return pending
  const started = runCheck(watch, deps).finally(() => {
    inFlight.delete(watch.id)
  })
  inFlight.set(watch.id, started)
  return started
}
