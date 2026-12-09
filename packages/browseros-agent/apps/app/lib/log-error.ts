/**
 * Logs an unexpected error to this extension page's own console, with optional
 * context for whoever is debugging it. Nothing is sent anywhere: Roo has no
 * crash reporting, so the console is the only record.
 */
export function logError(
  error: unknown,
  context?: Record<string, unknown>,
): void {
  // biome-ignore lint/suspicious/noConsole: the console is the only error sink.
  console.error(error, ...(context ? [context] : []))
}
