import type { ChallengeDetection } from './challenge'

/**
 * Solver state for human-verification hand-offs.
 *
 * Roo never solves a CAPTCHA itself: the agent hands the tab to the user
 * (`ask_user` kind "takeover"), and the user is the solver. While they work,
 * the agent must not navigate, reload or close that tab, or the challenge
 * (and the user's progress on it) is thrown away. This registry records the
 * hand-off per page so snapshot/read can report the solver state and the
 * tool framework can refuse navigation mid-solve:
 *
 *   solving     handed to the user, not answered yet
 *   solved      the user finished and the challenge is gone
 *   unsolved    the user finished but the challenge is still showing
 *   unavailable nobody can solve it (an unattended, scheduled run)
 */

export type SolverState = 'solving' | 'solved' | 'unsolved' | 'unavailable'

export interface ChallengeHandoff {
  pageId: number
  provider: string
  state: SolverState
  since: number
}

const registries = new WeakMap<object, Map<number, ChallengeHandoff>>()

function registryFor(session: object): Map<number, ChallengeHandoff> {
  const key =
    ((session as { protocol?: unknown }).protocol as object | undefined) ??
    session
  let registry = registries.get(key)
  if (!registry) {
    registry = new Map()
    registries.set(key, registry)
  }
  return registry
}

export function beginChallengeHandoff(
  session: object,
  pageId: number,
  detection: ChallengeDetection,
  now = Date.now(),
): ChallengeHandoff {
  const handoff: ChallengeHandoff = {
    pageId,
    provider: detection.provider,
    state: 'solving',
    since: now,
  }
  registryFor(session).set(pageId, handoff)
  return handoff
}

/** Records how a finished hand-off ended, from a fresh probe of the page. */
export function settleChallengeHandoff(
  session: object,
  pageId: number,
  stillShowing: ChallengeDetection | null,
): ChallengeHandoff | undefined {
  const handoff = registryFor(session).get(pageId)
  if (!handoff) return undefined
  handoff.state = stillShowing ? 'unsolved' : 'solved'
  if (stillShowing) handoff.provider = stillShowing.provider
  return handoff
}

/** The user withdrew or the run stopped: no one is solving any more. */
export function abandonChallengeHandoff(session: object, pageId: number): void {
  registryFor(session).delete(pageId)
}

export function challengeHandoffOf(
  session: object,
  pageId: number,
): ChallengeHandoff | undefined {
  return registryFor(session).get(pageId)
}

/** Tool calls that would throw away the page a user is solving on. */
function navigatesAway(toolName: string, args: Record<string, unknown>) {
  switch (toolName) {
    case 'navigate':
      return true
    case 'tabs':
      return args.action === 'close'
    case 'network_route':
      return args.action === 'offline'
    default:
      return false
  }
}

/** A refusal while the user is solving a challenge on this page, else null. */
export function handoffBlocksCall(
  session: object,
  toolName: string,
  args: Record<string, unknown>,
): string | null {
  if (typeof args.page !== 'number' || !navigatesAway(toolName, args)) {
    return null
  }
  const handoff = challengeHandoffOf(session, args.page)
  if (handoff?.state !== 'solving') return null
  return `the user is solving a ${handoff.provider} check on page ${args.page} right now (solver state: solving). Navigating, reloading or closing the tab would throw their progress away. Wait for their answer (ask_user_wait) and continue on this page afterwards.`
}

/** Line for snapshot/read notes describing the solver state. */
export function describeSolverState(
  handoff: ChallengeHandoff | undefined,
  attended: boolean | undefined,
  now = Date.now(),
): string | null {
  if (attended === false && handoff?.state !== 'solved') {
    return 'Solver state: unavailable. This run is unattended, so nobody can complete the check: stop and report that the site asks for human verification.'
  }
  if (!handoff) return null
  const seconds = Math.max(0, Math.round((now - handoff.since) / 1000))
  switch (handoff.state) {
    case 'solving':
      return `Solver state: solving (handed to the user ${seconds}s ago). Do not navigate, reload or close this tab; wait with ask_user_wait.`
    case 'unsolved':
      return 'Solver state: unsolved. The user finished but the check is still showing; ask them again or report the blocker.'
    case 'solved':
      return 'Solver state: solved.'
    case 'unavailable':
      return 'Solver state: unavailable.'
  }
}
