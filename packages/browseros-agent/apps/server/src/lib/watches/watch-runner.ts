/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Background loop that checks due page watches.
 *
 * Started by the HTTP server bootstrap (api/server.ts) with the process's
 * BrowserSession and stopped on shutdown. Every TICK_MS it lists watches,
 * picks the due ones and checks them one at a time, so at most one watch tab
 * is open in the user's browser at once. A tick that is still working when the
 * next one fires is not overlapped; the next tick simply finds the remaining
 * watches still due. The interval timer is unref'd so it never keeps the
 * process alive on its own.
 */

import type { BrowserSession } from '@browseros/browser-core/core/session'
import { logger } from '../logger'
import { checkWatch, selectDueWatches } from './watch-checker'
import { dbPageWatchStore, type PageWatchStore } from './watch-store'

const TICK_MS = 60_000

export interface PageWatchRunnerOptions {
  browserSession?: BrowserSession | null
  store?: PageWatchStore
  now?: () => number
}

export class PageWatchRunner {
  private timer: ReturnType<typeof setInterval> | null = null
  private ticking = false
  private stopped = false
  private readonly store: PageWatchStore

  constructor(private readonly options: PageWatchRunnerOptions = {}) {
    this.store = options.store ?? dbPageWatchStore
  }

  start(): void {
    if (this.timer) return
    this.stopped = false
    this.timer = setInterval(() => void this.tick(), TICK_MS)
    this.timer.unref?.()
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** One pass over the due watches. Public for tests and manual triggering. */
  async tick(): Promise<number> {
    if (this.ticking) return 0
    this.ticking = true
    let checked = 0
    try {
      const now = (this.options.now ?? Date.now)()
      const due = selectDueWatches(await this.store.list(), now)
      for (const watch of due) {
        if (this.stopped) break
        await checkWatch(watch, {
          store: this.store,
          browserSession: this.options.browserSession,
          now: this.options.now,
        })
        checked++
      }
    } catch (error) {
      logger.warn('Page watch pass failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    } finally {
      this.ticking = false
    }
    return checked
  }
}
