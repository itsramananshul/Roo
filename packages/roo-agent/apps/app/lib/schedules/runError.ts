export const ALREADY_RUNNING_MESSAGE = 'This task is already running'

/** What the pages say when "Run now" or "Retry" did not start a run. */
export function runErrorText(error: unknown): string {
  return error instanceof Error && error.message === ALREADY_RUNNING_MESSAGE
    ? ALREADY_RUNNING_MESSAGE
    : 'Couldn’t run the scheduled task. Please try again.'
}
