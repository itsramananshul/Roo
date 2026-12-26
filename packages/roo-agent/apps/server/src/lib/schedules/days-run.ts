/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { DayRun } from '../db/schema'
import { logger } from '../logger'
import type { ScheduledJobStore } from './schedule-store'

/** Days a daily job remembers; a flight can go back to the day before. */
const MAX_DAYS_PER_JOB = 7
/** A run this far in the future was before the clock was set back. */
const CLOCK_SET_BACK_MS = 12 * 60 * 60_000

/** The local days daily jobs already had their run on. */
export class DaysRun {
  constructor(
    private readonly jobs: Pick<
      ScheduledJobStore,
      'get' | 'list' | 'setDaysRun'
    >,
    private readonly now: () => number,
  ) {}

  /** `day` can also be the name of an occurrence, which ends with its day. */
  isFuture(at: number, day: string): boolean {
    if (at <= this.now() + CLOCK_SET_BACK_MS) return false
    // Set back within today, which must not come twice.
    const today = new Date(this.now()).toLocaleDateString('sv')
    return !day.endsWith(today)
  }

  async of(jobId: string): Promise<DayRun[]> {
    const job = await this.jobs.get(jobId)
    return (job?.daysRun ?? []).filter(({ at, day }) => !this.isFuture(at, day))
  }

  /** Adds a run to the days `of` gave. */
  async record(
    { jobId, day }: { jobId: string; day?: string },
    daysRun: DayRun[],
  ): Promise<void> {
    if (!day || daysRun.some((run) => run.day === day)) return
    const days = [...daysRun, { day, at: this.now() }].slice(-MAX_DAYS_PER_JOB)
    try {
      await this.jobs.setDaysRun(jobId, days)
    } catch (error) {
      logger.warn('Could not record the day of a scheduled run', {
        jobId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  async forgetFuture(): Promise<void> {
    for (const { id, daysRun } of await this.jobs.list()) {
      const past = daysRun?.filter(({ at, day }) => !this.isFuture(at, day))
      if (past && past.length < (daysRun?.length ?? 0)) {
        await this.jobs.setDaysRun(id, past)
      }
    }
  }
}
