import {
  type CachedAction,
  describeAction,
  TARGETED_KINDS,
} from './cached-action'
import { type LocatorBundle, matchesIdentity, urlMatches } from './locator'

/**
 * Deterministic replay of cached actions with self-healing.
 *
 *   for each step:
 *     locate: CSS -> XPath -> text candidates, each validated against the
 *             live accessibility role/name           -> "hit"
 *             (a hit through XPath or text rewrites the entry's selectors)
 *     miss:   ask `heal` once for the target           -> "healed"
 *             (the entry is rewritten with the healed locator)
 *     no heal available: stop at this step             -> the model takes over
 *
 * The engine talks to the page only through ReplayDriver, so the same code
 * runs against CDP (cdp-driver.ts) and against the fake page in its tests.
 * No step here calls a model; `heal` is how the caller brings one in.
 */

export type ReplayStepStatus = 'hit' | 'healed' | 'model'

export type LocateStrategy = 'css' | 'xpath' | 'text'

export interface ReplayStepReport {
  index: number
  label: string
  status: ReplayStepStatus
  /** Which locator found the target on a hit. */
  via?: LocateStrategy
}

export type ReplayStopReason = 'needs_model' | 'needs_value' | 'failed'

export interface ReplayOutcome {
  steps: ReplayStepReport[]
  completed: boolean
  stoppedAt?: {
    index: number
    reason: ReplayStopReason
    detail: string
    action: CachedAction
  }
}

/** The page operations replay needs. */
export interface ReplayDriver {
  currentUrl(): Promise<string | undefined>
  /** Elements one locator strategy finds, best first (bounded by the driver). */
  candidates(bundle: LocatorBundle, strategy: LocateStrategy): Promise<number[]>
  /** Live accessibility role, name and text of an element. */
  identity(
    backendNodeId: number,
  ): Promise<{ role: string; name: string; text?: string } | undefined>
  /** Performs the action, on `backendNodeId` for targeted kinds. */
  perform(action: CachedAction, backendNodeId?: number): Promise<void>
  /** A fresh bundle for an element found by a fallback strategy. */
  capture(
    backendNodeId: number,
    identity: { role: string; name: string },
  ): Promise<LocatorBundle>
  /** Lets the page finish what the last action started (a load, a render). */
  settle(): Promise<void>
  /** Waits between attempts to find a target that has not rendered yet. */
  pause(ms: number): Promise<void>
}

export interface HealedTarget {
  backendNodeId: number
  locator: LocatorBundle
}

export interface ReplayOptions {
  startAt?: number
  /** Attempts to find a target that is not on the page yet. */
  locateAttempts?: number
  pauseMs?: number
  /**
   * Called once for a step whose target the cache cannot find. Return the
   * element the model picked, or undefined to stop and hand the step back.
   */
  heal?: (
    index: number,
    action: CachedAction,
    reason: string,
  ) => Promise<HealedTarget | undefined>
  /** Persists a rewritten entry (refreshed selectors or a healed target). */
  onUpdate?: (
    index: number,
    action: CachedAction,
    status: ReplayStepStatus,
  ) => Promise<void>
}

const STRATEGIES: readonly LocateStrategy[] = ['css', 'xpath', 'text']
const DEFAULT_LOCATE_ATTEMPTS = 8
const DEFAULT_PAUSE_MS = 250

type Located =
  | {
      ok: true
      backendNodeId: number
      via: LocateStrategy
      identity: { role: string; name: string }
    }
  | { ok: false; reason: string }

function hasStrategy(bundle: LocatorBundle, strategy: LocateStrategy): boolean {
  if (strategy === 'css') return Boolean(bundle.css)
  if (strategy === 'xpath') return Boolean(bundle.xpath)
  return Boolean(bundle.text)
}

/** One pass over the strategies; the first validated candidate wins. */
async function locateOnce(
  driver: ReplayDriver,
  bundle: LocatorBundle,
): Promise<Located> {
  const url = await driver.currentUrl()
  if (!urlMatches(bundle.urlPattern, url)) {
    return {
      ok: false,
      reason: `the page is ${url ?? 'unknown'}, but the step was recorded on ${bundle.urlPattern}`,
    }
  }
  let seen = 0
  for (const strategy of STRATEGIES) {
    if (!hasStrategy(bundle, strategy)) continue
    for (const backendNodeId of await driver.candidates(bundle, strategy)) {
      seen++
      const identity = await driver.identity(backendNodeId)
      if (identity && matchesIdentity(bundle, identity)) {
        return { ok: true, backendNodeId, via: strategy, identity }
      }
    }
  }
  return {
    ok: false,
    reason:
      seen === 0
        ? `no element matches the recorded selectors for ${bundle.role} "${bundle.name}"`
        : `the elements the recorded selectors find are no longer ${bundle.role} "${bundle.name}"`,
  }
}

/** Locates with a few bounded retries for targets that render late. */
export async function locate(
  driver: ReplayDriver,
  bundle: LocatorBundle,
  attempts = DEFAULT_LOCATE_ATTEMPTS,
  pauseMs = DEFAULT_PAUSE_MS,
): Promise<Located> {
  let last: Located = { ok: false, reason: 'not located' }
  for (let attempt = 0; attempt < Math.max(1, attempts); attempt++) {
    last = await locateOnce(driver, bundle)
    if (last.ok) return last
    if (attempt < attempts - 1) await driver.pause(pauseMs)
  }
  return last
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Performs one step and waits for the page to settle; returns the error text on failure. */
async function performStep(
  driver: ReplayDriver,
  action: CachedAction,
  backendNodeId?: number,
): Promise<string | undefined> {
  try {
    await driver.perform(action, backendNodeId)
    await driver.settle()
    return undefined
  } catch (error) {
    return errorText(error)
  }
}

/** A step that types a value the cache does not hold (never stored, or a secret). */
function lacksValue(action: CachedAction): boolean {
  const needsValue =
    action.kind === 'fill' || action.kind === 'type' || action.kind === 'select'
  return (
    Boolean(action.secret) || (needsValue && typeof action.value !== 'string')
  )
}

/** Replays `actions` from `startAt`, reporting each step's cache status. */
export async function replayActions(
  actions: readonly CachedAction[],
  driver: ReplayDriver,
  options: ReplayOptions = {},
): Promise<ReplayOutcome> {
  const steps: ReplayStepReport[] = []
  const start = Math.max(0, options.startAt ?? 0)
  const stop = (
    index: number,
    reason: ReplayStopReason,
    detail: string,
  ): ReplayOutcome => ({
    steps,
    completed: false,
    stoppedAt: {
      index,
      reason,
      detail,
      action: actions[index] as CachedAction,
    },
  })

  for (let index = start; index < actions.length; index++) {
    const action = actions[index] as CachedAction
    const label = describeAction(action)
    if (lacksValue(action)) {
      return stop(
        index,
        'needs_value',
        'this step types a value that was never stored (a password, code or card number)',
      )
    }

    if (!TARGETED_KINDS.has(action.kind)) {
      const failed = await performStep(driver, action)
      if (failed) return stop(index, 'failed', failed)
      steps.push({ index, label, status: 'hit' })
      continue
    }

    if (!action.locator) {
      return stop(index, 'needs_model', 'the step has no recorded target')
    }
    const found = await locate(
      driver,
      action.locator,
      options.locateAttempts,
      options.pauseMs,
    )
    if (found.ok) {
      // Found through a fallback: rewrite the selectors so the next run hits
      // on the first try. Captured before acting, while the element is
      // certainly still there (a click may navigate away or remove it).
      const refreshed =
        found.via === 'css'
          ? undefined
          : await driver
              .capture(found.backendNodeId, found.identity)
              .catch(() => undefined)
      const failed = await performStep(driver, action, found.backendNodeId)
      if (failed) return stop(index, 'failed', failed)
      steps.push({ index, label, status: 'hit', via: found.via })
      if (refreshed) {
        await options.onUpdate?.(
          index,
          { ...action, locator: refreshed },
          'hit',
        )
      }
      continue
    }

    const healed = options.heal
      ? await options.heal(index, action, found.reason)
      : undefined
    if (!healed) return stop(index, 'needs_model', found.reason)
    const rewritten: CachedAction = { ...action, locator: healed.locator }
    const failed = await performStep(driver, rewritten, healed.backendNodeId)
    if (failed) return stop(index, 'failed', failed)
    steps.push({ index, label: describeAction(rewritten), status: 'healed' })
    await options.onUpdate?.(index, rewritten, 'healed')
  }
  return { steps, completed: true }
}
