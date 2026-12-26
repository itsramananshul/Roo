/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { and, eq, isNull } from 'drizzle-orm'
import type { RooDatabase } from '../db'
import { type ProviderRow, providers, scheduledJobs } from '../db/schema'

/**
 * Deletes a model provider or a coding agent, both rows of one table. Every
 * delete goes through here: the database clears the row from the scheduled
 * tasks that named it, and a task with no provider runs on the default one, so
 * those tasks first have to be marked as having lost theirs. Tasks that never
 * named one go on with the next default; with nothing left they are held too,
 * or they would start again by themselves on whatever is added later.
 */
export function deleteProviderRow(
  db: RooDatabase,
  id: string,
  kind?: ProviderRow['kind'],
): boolean {
  return db.transaction((tx) => {
    const row = tx
      .select({ name: providers.name })
      .from(providers)
      .where(
        and(eq(providers.id, id), kind ? eq(providers.kind, kind) : undefined),
      )
      .get()
    if (!row) return false
    tx.update(scheduledJobs)
      .set({ deletedProviderName: row.name })
      .where(eq(scheduledJobs.providerId, id))
      .run()
    tx.delete(providers).where(eq(providers.id, id)).run()
    if (!tx.select({ id: providers.id }).from(providers).limit(1).get()) {
      tx.update(scheduledJobs)
        .set({ deletedProviderName: row.name })
        .where(
          and(
            isNull(scheduledJobs.providerId),
            isNull(scheduledJobs.deletedProviderName),
          ),
        )
        .run()
    }
    return true
  })
}
