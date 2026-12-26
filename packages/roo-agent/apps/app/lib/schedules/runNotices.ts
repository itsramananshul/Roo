import type { ScheduledJobRun } from './scheduleTypes'

/**
 * What Roo told the user about a run that its result does not say already. A
 * notice from while the run was going is part of the answer, unless the run
 * failed or was stopped; one from after its end never is.
 */
export function untoldNotices({ result, notices }: ScheduledJobRun): string[] {
  let rest = result ?? ''
  return (notices ?? []).filter((notice) => {
    const at = rest.indexOf(notice)
    if (at < 0) return true
    // The same words can be about a second file.
    rest = rest.slice(0, at) + rest.slice(at + notice.length)
    return false
  })
}

/** The whole text of a run: its result, and below it what else Roo told. */
export function runText(run: ScheduledJobRun): string {
  return [run.result, ...untoldNotices(run)].filter(Boolean).join('\n\n')
}
