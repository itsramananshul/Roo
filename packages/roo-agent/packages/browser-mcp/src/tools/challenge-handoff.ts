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

interface HandoffLookupSession {
  pages?: {
    getInfo?: (
      pageId: number,
    ) => { groupId?: string; windowId?: number } | undefined
    list?: () => Promise<
      Array<{ pageId: number; tabId: number; windowId?: number }>
    >
    resolveTabIds?: (tabIds: number[]) => Promise<Map<number, number>>
  }
  cdp?: (method: string, params?: Record<string, unknown>) => Promise<unknown>
}

function refusalFor(session: object, pageId: number): string | null {
  const handoff = challengeHandoffOf(session, pageId)
  if (handoff?.state !== 'solving') return null
  return `the user is solving a ${handoff.provider} check on page ${pageId} right now (solver state: solving). Navigating, reloading or closing the tab would throw their progress away. Wait for their answer (ask_user_wait) and continue on this page afterwards.`
}

/** Pages a call would take away from the user who is solving a check on them. */
function targetPageIds(
  session: object,
  toolName: string,
  args: Record<string, unknown>,
): number[] {
  switch (toolName) {
    case 'navigate':
      return typeof args.page === 'number' ? [args.page] : []
    case 'tabs': {
      if (args.action !== 'close') return []
      const ids: number[] = []
      if (typeof args.page === 'number') ids.push(args.page)
      if (Array.isArray(args.pages)) {
        for (const pageId of args.pages) {
          if (typeof pageId === 'number') ids.push(pageId)
        }
      }
      return [...new Set(ids)]
    }
    case 'tab_groups': {
      if (args.action !== 'close' || typeof args.groupId !== 'string') {
        return []
      }
      const pages = (session as HandoffLookupSession).pages
      return [...registryFor(session).keys()].filter(
        (pageId) => pages?.getInfo?.(pageId)?.groupId === args.groupId,
      )
    }
    case 'windows': {
      if (args.action !== 'close' || typeof args.windowId !== 'number') {
        return []
      }
      const pages = (session as HandoffLookupSession).pages
      return [...registryFor(session).keys()].filter(
        (pageId) => pages?.getInfo?.(pageId)?.windowId === args.windowId,
      )
    }
    case 'network_route':
      return args.action === 'offline' && typeof args.page === 'number'
        ? [args.page]
        : []
    default:
      return []
  }
}

/** A refusal while the user is solving a challenge on this page, else null. */
export function handoffBlocksCall(
  session: object,
  toolName: string,
  args: Record<string, unknown>,
): string | null {
  for (const pageId of targetPageIds(session, toolName, args)) {
    const refusal = refusalFor(session, pageId)
    if (refusal) return refusal
  }
  return null
}

/**
 * Like handoffBlocksCall, also looking up the pages a tab group or window
 * holds when the cached page info does not say.
 */
export async function handoffBlocksCallAsync(
  session: object,
  toolName: string,
  args: Record<string, unknown>,
): Promise<string | null> {
  const direct = handoffBlocksCall(session, toolName, args)
  if (direct) return direct
  const known = registries.get(
    ((session as { protocol?: unknown }).protocol as object | undefined) ??
      session,
  )
  if (!known?.size) return null
  const lookup = session as HandoffLookupSession
  const pages = lookup.pages
  if (!pages) return null
  try {
    if (
      toolName === 'tab_groups' &&
      args.action === 'close' &&
      typeof args.groupId === 'string' &&
      typeof lookup.cdp === 'function' &&
      typeof pages.resolveTabIds === 'function'
    ) {
      const result = (await lookup.cdp('Browser.getTabGroups')) as {
        groups?: Array<{ groupId: string; tabIds: number[] }>
      }
      const group = result?.groups?.find((g) => g.groupId === args.groupId)
      if (!group) return null
      for (const pageId of (await pages.resolveTabIds(group.tabIds)).values()) {
        const refusal = refusalFor(session, pageId)
        if (refusal) return refusal
      }
    }
    if (
      toolName === 'windows' &&
      args.action === 'close' &&
      typeof args.windowId === 'number' &&
      typeof pages.list === 'function'
    ) {
      for (const page of await pages.list()) {
        if (page.windowId !== args.windowId) continue
        const refusal = refusalFor(session, page.pageId)
        if (refusal) return refusal
      }
    }
  } catch {
    const solving = [...registryFor(session).entries()]
      .filter(([, handoff]) => handoff.state === 'solving')
      .map(([pageId]) => pageId)
    if (solving.length > 0) {
      return `could not check whether this close would affect page ${solving.join(', ')}, where the user is solving a check right now (solver state: solving). Wait for their answer (ask_user_wait) and continue afterwards.`
    }
    return null
  }
  return null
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
