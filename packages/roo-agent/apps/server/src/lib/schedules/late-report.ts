import type { ScheduledJobRunRow } from '../db/schema'
import { GUESSED_ERRORS, type RunClaims } from './run-claims'
import type { ScheduledJobRunStore, ScheduledJobRunUpsert } from './run-store'

/** What the app and the server write for a run the user stopped. */
const STOPPED_MESSAGE = 'Cancelled by user'

/**
 * Whether a report would replace a result that is final. A profile that was cut
 * off sends what it still has when it is back, and by then another one may have
 * finished the run, or the user stopped it. An answer always counts: it comes
 * from the one chat of the run.
 */
export function isTooLate(
  known: ScheduledJobRunRow | null,
  report: Pick<ScheduledJobRunRow, 'status'> & { completedAt?: number | null },
): boolean {
  if (!known || known.status === 'running') return false
  if (report.status === 'completed') return false
  if (known.status === 'completed') return true
  if (known.error === STOPPED_MESSAGE) return true
  if (known.error && GUESSED_ERRORS.includes(known.error)) return false
  return (
    report.status === 'failed' &&
    (report.completedAt ?? 0) < (known.completedAt ?? 0)
  )
}

/**
 * Leaves out reports that come too late, or from a profile that no longer has
 * the run. They count as saved, so that they are not sent again.
 */
export function withoutLateReports(
  store: ScheduledJobRunStore,
  claims?: Partial<Pick<RunClaims, 'isHeldByAnother' | 'liveRunIds'>>,
): Omit<ScheduledJobRunStore, 'upsert'> & {
  upsert: (
    run: ScheduledJobRunUpsert & { profileId?: string },
  ) => Promise<ScheduledJobRunRow>
} {
  return {
    ...store,
    upsert: async ({ profileId, ...run }) => {
      const known = await store.get(run.id)
      const isOutdated =
        isTooLate(known, run) ||
        (run.status !== 'completed' &&
          profileId !== undefined &&
          claims?.isHeldByAnother?.(run.id, profileId))
      return known && isOutdated ? known : store.upsert(run)
    },
  }
}
