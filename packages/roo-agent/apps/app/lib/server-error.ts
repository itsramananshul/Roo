/**
 * The first reason in a request validator's answer. The server refuses a bad
 * value with `{ error: { name: 'ZodError', message: '<issues as JSON>' } }`,
 * unlike its own refusals, which are `{ error: 'text' }`.
 */
function validationReason(error: unknown): string | undefined {
  const message = (error as { message?: unknown } | null)?.message
  if (typeof message !== 'string') return undefined
  try {
    const issues = JSON.parse(message) as Array<{ message?: string }>
    return issues[0]?.message
  } catch {
    return message
  }
}

/**
 * What to tell the user about a request that failed. The browser's own words
 * for a server that could not be reached mean nothing to them.
 */
export function failureReason(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined
  return error.message === 'Failed to fetch'
    ? 'Roo’s local server didn’t answer. Please try again.'
    : error.message
}

/**
 * The error to show for a failed server response.
 *
 * Takes the minimal shape it reads rather than `Response`: the Hono client
 * returns a `ClientResponse`, which is not structurally the global one.
 */
export async function serverError(response: {
  status: number
  json: () => Promise<unknown>
}): Promise<Error> {
  const body = (await response.json().catch(() => null)) as {
    error?: unknown
  } | null
  const reason =
    typeof body?.error === 'string' ? body.error : validationReason(body?.error)
  return new Error(reason || `Request failed with status ${response.status}`)
}
