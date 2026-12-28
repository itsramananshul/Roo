import type { AcpRuntime, AcpxIdleUpdate } from './types'

/** The parts of acpx's session owner this needs; acpx does not export them. */
interface SessionOwner {
  sessionKey?: string
  /** Set while a turn runs: its updates reach the host as the turn's own. */
  activeTurn?: unknown
  /** Set while a turn is prepared: updates are held back and come again. */
  bufferSessionUpdates?: boolean
  /** Where updates between turns are recorded. */
  projection?: unknown
}

interface RuntimeInternals {
  getManager?: () => Promise<{
    routeOwnedSessionUpdate?: (
      owner: SessionOwner,
      notification: { update: AcpxIdleUpdate },
    ) => void
  }>
}

/**
 * Calls `onUpdate` for each update an agent sends while no turn is running.
 *
 * acpx only writes those into its session record, where every text is cut to
 * 8,000 characters, so the record cannot give a long answer back whole.
 *
 * Throws when an acpx release changed those parts: what an agent says between
 * its turns would get lost without a word.
 */
export async function hearIdleUpdates(
  runtime: AcpRuntime,
  onUpdate: (sessionKey: string, update: AcpxIdleUpdate) => void,
): Promise<void> {
  const manager = await (runtime as RuntimeInternals).getManager?.()
  const route = manager?.routeOwnedSessionUpdate?.bind(manager)
  if (!manager || !route) {
    throw new Error(
      'This version of acpx cannot pass on what an agent says between its turns, so it was not started.',
    )
  }
  manager.routeOwnedSessionUpdate = (owner, notification) => {
    const isIdle =
      !owner.activeTurn && !owner.bufferSessionUpdates && owner.projection
    route(owner, notification)
    if (isIdle && owner.sessionKey) {
      onUpdate(owner.sessionKey, notification.update)
    }
  }
}
