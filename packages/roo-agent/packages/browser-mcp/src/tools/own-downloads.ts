import type { DownloadRecord } from './downloads-tracker'
import type { ToolContext } from './framework'

/**
 * Whether a finished download may count as a file the caller has made, which
 * it can read and send to websites unasked. One the user has refused, or that
 * the user has or may have started, never does. The server says so in
 * `agentId`, once the user has agreed or need not be asked; without a server
 * that asks (`downloadRefusal`) every collected download counts.
 */
export function isAgentsOwn(
  record: DownloadRecord,
  { caller, downloadRefusal }: ToolContext,
): boolean {
  return (
    !downloadRefusal ||
    (record.agentId !== undefined && record.agentId === caller?.id)
  )
}
