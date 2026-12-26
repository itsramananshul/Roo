/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { InferInsertModel, InferSelectModel } from 'drizzle-orm'
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { providers } from './providers'

/** A run of a daily job: its day on the computer's calendar, and when. */
export interface DayRun {
  /** YYYY-MM-DD. */
  day: string
  at: number
}

/**
 * Scheduled jobs, mirroring the shape the extension holds today.
 *
 * `providerId` points at the unified providers table, so a job can target an
 * ACP agent as readily as an LLM provider. While the two were separate tables
 * this reference could only ever name an LLM provider.
 *
 * A job whose provider is deleted is kept and must surface as needing
 * attention. The reference is cleared with the provider, which alone would make
 * the job look like one that follows the default, so `deletedProviderName` says
 * what it lost (see providers/delete-provider-row.ts). Until another provider
 * is chosen such a job does not run.
 *
 * Timestamps are epoch integers here while the extension holds ISO strings.
 * The database is internally consistent this way, and the route layer converts.
 */
export const scheduledJobs = sqliteTable(
  'scheduled_jobs',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    query: text('query').notNull(),
    scheduleType: text('schedule_type', {
      enum: ['daily', 'hourly', 'minutes'],
    }).notNull(),
    scheduleTime: text('schedule_time'),
    scheduleInterval: integer('schedule_interval'),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    providerId: text('provider_id').references(() => providers.id, {
      onDelete: 'set null',
    }),
    /** Name of the deleted provider this job was set to run on, if any. */
    deletedProviderName: text('deleted_provider_name'),
    lastRunAt: integer('last_run_at'),
    /** Extra attempts after a failed run, with backoff. 0 disables retry. */
    maxRetries: integer('max_retries').notNull().default(2),
    /** Raise a system notification when the final attempt fails. */
    notifyOnFailure: integer('notify_on_failure', { mode: 'boolean' })
      .notNull()
      .default(true),
    /**
     * The browser profile the job was last added, edited or switched on in. Its
     * connected apps and personalization are what the job was made with, so it
     * runs there when that profile is open. Null on jobs from before this was
     * recorded.
     */
    homeProfileId: text('home_profile_id'),
    /**
     * When that was: the wait for its next run began then. Null when only a
     * run made that profile the home, or the job is from before this.
     */
    homeSince: integer('home_since'),
    /**
     * The local days a daily job last ran on, so that it runs once a day in
     * whatever time zone the computer is. Null until it runs at its time.
     */
    daysRun: text('days_run', { mode: 'json' }).$type<DayRun[]>(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [index('scheduled_jobs_enabled_idx').on(table.enabled)],
)

export type ScheduledJobRow = InferSelectModel<typeof scheduledJobs>
export type NewScheduledJobRow = InferInsertModel<typeof scheduledJobs>
