/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Decides which open browser profile shows a page-watch notification.
 *
 * Every open profile polls the same changes, so before showing one it asks
 * here for the right to announce them. A claim belongs to one worker until it
 * confirms the notification was shown; a claim that is not confirmed in time
 * can be taken over by another profile, so closing, sleeping or crashing the
 * profile that was going to show it does not lose the change. Known changes
 * and the per-watch rate limit are kept in memory like the scheduled-run
 * claims: they only coordinate profiles open against this server process.
 */

/** Must match WATCH_NOTIFY_INTERVAL_MS in the extension's planner. */
export const WATCH_NOTIFY_INTERVAL_MS = 15 * 60_000
const DEFAULT_CLAIM_TTL_MS = 60_000
const KEEP_DONE_MS = 7 * 24 * 60 * 60_000
const MAX_DONE = 5_000

export type WatchNotificationStatus = 'granted' | 'done' | 'wait'

export interface WatchNotificationRef {
  watchId: string
  checkId: string
}

interface PendingClaim {
  workerId: string
  expiresAt: number
}

export class WatchNotificationClaims {
  readonly #pending = new Map<string, PendingClaim>()
  readonly #done = new Map<string, number>()
  readonly #watchNotifiedAt = new Map<string, number>()
  readonly #now: () => number
  readonly #claimTtlMs: number

  constructor(options: { now?: () => number; claimTtlMs?: number } = {}) {
    this.#now = options.now ?? Date.now
    this.#claimTtlMs = options.claimTtlMs ?? DEFAULT_CLAIM_TTL_MS
  }

  claim(
    workerId: string,
    changes: readonly WatchNotificationRef[],
  ): Record<string, WatchNotificationStatus> {
    const now = this.#now()
    this.#prune(now)
    const statuses: Record<string, WatchNotificationStatus> = {}
    for (const { watchId, checkId } of changes) {
      if (this.#done.has(checkId)) {
        statuses[checkId] = 'done'
        continue
      }
      const pending = this.#pending.get(checkId)
      if (pending && pending.expiresAt > now) {
        statuses[checkId] = 'wait'
        continue
      }
      this.#pending.delete(checkId)
      const last = this.#watchNotifiedAt.get(watchId)
      if (
        last !== undefined &&
        last <= now &&
        now - last < WATCH_NOTIFY_INTERVAL_MS
      ) {
        statuses[checkId] = 'done'
        continue
      }
      this.#pending.set(checkId, {
        workerId,
        expiresAt: now + this.#claimTtlMs,
      })
      statuses[checkId] = 'granted'
    }
    return statuses
  }

  ack(workerId: string, changes: readonly WatchNotificationRef[]): void {
    const now = this.#now()
    for (const { watchId, checkId } of changes) {
      const pending = this.#pending.get(checkId)
      if (pending && pending.workerId !== workerId) continue
      if (this.#done.has(checkId)) continue
      this.#pending.delete(checkId)
      this.#done.set(checkId, now)
      this.#watchNotifiedAt.set(watchId, now)
    }
    this.#prune(now)
  }

  #prune(now: number): void {
    const cutoff = now - KEEP_DONE_MS
    for (const [checkId, pending] of this.#pending) {
      if (pending.expiresAt <= now) this.#pending.delete(checkId)
    }
    for (const [checkId, at] of this.#done) {
      if (at <= cutoff) this.#done.delete(checkId)
    }
    while (this.#done.size > MAX_DONE) {
      const oldest = this.#done.keys().next().value
      if (oldest === undefined) break
      this.#done.delete(oldest)
    }
    for (const [watchId, at] of this.#watchNotifiedAt) {
      if (at <= cutoff) this.#watchNotifiedAt.delete(watchId)
    }
    while (this.#watchNotifiedAt.size > MAX_DONE) {
      const oldest = this.#watchNotifiedAt.keys().next().value
      if (oldest === undefined) break
      this.#watchNotifiedAt.delete(oldest)
    }
  }
}
