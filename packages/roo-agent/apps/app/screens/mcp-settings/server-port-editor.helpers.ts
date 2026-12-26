export const PROXY_PORT_MIN = 9000
export const PROXY_PORT_MAX = 9999

export type ParseResult =
  | { ok: true; port: number }
  | { ok: false; error: string }

/**
 * Validate a user-entered proxy port. Accepts only whole numbers in the
 * Roo port band (9000–9999); rejects empty, non-numeric, and fractional
 * input rather than letting parseInt silently truncate (e.g. "9000.5").
 */
export function parseProxyPort(raw: string): ParseResult {
  const trimmed = raw.trim()
  if (trimmed === '') {
    return { ok: false, error: 'Enter a port number' }
  }
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, error: 'Enter a valid port number' }
  }
  const port = Number(trimmed)
  if (port < PROXY_PORT_MIN || port > PROXY_PORT_MAX) {
    return {
      ok: false,
      error: `Port must be between ${PROXY_PORT_MIN} and ${PROXY_PORT_MAX}`,
    }
  }
  return { ok: true, port }
}

export interface PortChangeSteps {
  /** The port in use now, or null when it can't be read. */
  readPort: () => Promise<number | null>
  writePort: (port: number) => Promise<boolean>
  waitUntilHealthy: () => Promise<boolean>
}

/**
 * Moves the server to `port`; false, with the old port put back, when nothing
 * answers there. The saved port is the address every page shows and every
 * connected app is given, so it must not stay on one where nothing listens.
 */
export async function changeProxyPort(
  port: number,
  steps: PortChangeSteps,
): Promise<boolean> {
  const previous = await steps.readPort()
  if (!(await steps.writePort(port))) throw new Error('Failed to update port')
  if (await steps.waitUntilHealthy()) return true
  if (previous !== null) await steps.writePort(previous)
  return false
}
