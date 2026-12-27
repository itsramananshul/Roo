/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Background loop that checks due page watches.
 *
 * Started by the HTTP server bootstrap (api/server.ts) with the process's
 * BrowserSession and stopped on shutdown. Every TICK_MS it lists watches,
 * picks the due ones and checks them one at a time. A tick that is still
 * working when the next one fires is not overlapped; the next tick simply
 * finds the remaining watches still due. The interval timer is unref'd so it
 * never keeps the process alive on its own.
 *
 * No check is cut off by a clock. A page still loading after one tick is
 * reported as "still loading" and left running while the tick moves on to
 * the next watch; it stays due (its last check time only moves when the read
 * finishes), so the next tick picks it up again and, through checkWatch's
 * in-flight sharing, waits on the same load rather than starting another.
 */

import type { BrowserSession } from '@roo/browser-core/core/session'
import type { PageWatchRow } from '../db/schema'
import { logger } from '../logger'
import { checkWatch, selectDueWatches } from './watch-checker'
import { dbPageWatchStore, type PageWatchStore } from './watch-store'

const TICK_MS = 60_000

export interface PageWatchRunnerOptions {
  browserSession?: BrowserSession | null
  store?: PageWatchStore
  now?: () => number
  /** How long a tick waits on one watch before reporting it still loading. */
  reportAfterMs?: number
  /** Injectable for tests; defaults to reading the page. */
  readText?: (watch: PageWatchRow) => Promise<string>
}

/** What one tick did with each due watch. */
export interface PageWatchTickResult {
  checked: string[]
  stillLoading: string[]
}

export class PageWatchRunner {
  private timer: ReturnType<typeof setInterval> | null = null
  private ticking = false
  private stopped = false
  private abort = new AbortController()
  private readonly store: PageWatchStore

  constructor(private readonly options: PageWatchRunnerOptions = {}) {
    this.store = options.store ?? dbPageWatchStore
  }

  start(): void {
    if (this.timer) return
    this.stopped = false
    if (this.abort.signal.aborted) this.abort = new AbortController()
    this.timer = setInterval(() => void this.tick(), TICK_MS)
    this.timer.unref?.()
  }

  stop(): void {
    this.stopped = true
    // Ends fallback fetches still loading; there is nobody left to record them.
    this.abort.abort()
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** One pass over the due watches. Public for tests and manual triggering. */
  async tick(): Promise<PageWatchTickResult> {
    const result: PageWatchTickResult = { checked: [], stillLoading: [] }
    if (this.ticking) return result
    this.ticking = true
    try {
      const watches = await this.store.list()
      // Read after the list, so a check that just finished is not in the future.
      const now = (this.options.now ?? Date.now)()
      // A check records when it finished, a few seconds into its tick. Without
      // this allowance a minute watch would miss the next tick and run every
      // two minutes instead.
      const due = selectDueWatches(watches, now, TICK_MS)
      for (const listed of due) {
        if (this.stopped) break
        const watch =
          typeof this.store.get === 'function'
            ? await this.store.get(listed.id)
            : listed
        if (!watch?.enabled) continue
        const check = checkWatch(watch, {
          store: this.store,
          browserSession: this.options.browserSession,
          now: this.options.now,
          readText: this.options.readText,
          signal: this.abort.signal,
        })
        if (await settlesWithin(check, this.options.reportAfterMs ?? TICK_MS)) {
          const done = await check.catch(() => null)
          if (!done?.skipped) result.checked.push(watch.id)
        } else {
          result.stillLoading.push(watch.id)
          logger.info('Page watch still loading; checking again next tick', {
            watchId: watch.id,
          })
        }
      }
    } catch (error) {
      logger.warn('Page watch pass failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    } finally {
      this.ticking = false
    }
    return result
  }
}

/**
 * Whether `work` settles within `ms`. The work is not cancelled either way;
 * a false only means the caller stops waiting on it for now.
 */
async function settlesWithin(work: Promise<unknown>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const reported = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms)
  })
  try {
    return await Promise.race([
      work.then(
        () => true,
        () => true,
      ),
      reported,
    ])
  } finally {
    clearTimeout(timer)
  }
}
