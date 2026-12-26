/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { eq, sql } from 'drizzle-orm'
import { getDb } from '../db'
import { scheduledJobRuns } from '../db/schema'
import { logger } from '../logger'

/**
 * Adds something Roo itself has to tell the user to the scheduled run that
 * streams from this chat. The run may be over: a page it opened can still
 * start a download. Nothing else about the run changes, and the app, which
 * writes the run's text, never writes these. False when the run is not in the
 * history any more.
 */
export async function addRunNotice(
  conversationId: string,
  markdown: string,
): Promise<boolean> {
  const { notices } = scheduledJobRuns
  const told = await getDb()
    .update(scheduledJobRuns)
    // In one step, so that two at once cannot replace each other.
    .set({
      notices: sql`json_insert(coalesce(${notices}, '[]'), '$[#]', ${markdown})`,
    })
    .where(eq(scheduledJobRuns.conversationId, conversationId))
    .returning({ id: scheduledJobRuns.id })
  return told.length > 0
}

/** Adds it in the background, and has the open pages show it. */
export function runNoticeWriter(runs: { announceScheduleChange(): void }) {
  return (conversationId: string, markdown: string): void => {
    addRunNotice(conversationId, markdown)
      .then((added) => {
        if (added) runs.announceScheduleChange()
      })
      .catch((error) =>
        logger.warn('Could not add a notice to a scheduled run', {
          conversationId,
          error: error instanceof Error ? error.message : String(error),
        }),
      )
  }
}
