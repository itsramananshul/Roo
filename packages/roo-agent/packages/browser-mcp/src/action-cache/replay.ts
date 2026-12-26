import {
  type CachedAction,
  describeAction,
  TARGETED_KINDS,
} from './cached-action'
import { type LocatorBundle, matchesIdentity, urlMatches } from './locator'
import { type LiveRow, MAX_ROW_TARGETS, rowLabel } from './row'

/**
 * Deterministic replay of cached actions with self-healing.
 *
 *   for each step:
 *     locate: CSS -> XPath -> text candidates, each validated against the
 *             live accessibility role/name           -> "hit"
 *             (a hit through XPath or text rewrites the entry's selectors)
 *     row:    in a list, the row must say what it said when recorded; if not,
 *             the one row that does is used, else this counts as a miss
 *     miss:   ask `heal` once for the target           -> "healed"
 *             (the entry is rewritten with the healed locator)
 *     no heal available: stop at this step             -> the model takes over
 *   a dialog opens at any moment: stop, and say whether the step was done
 *
 * The engine talks to the page only through ReplayDriver, so the same code
 * runs against CDP (cdp-driver.ts) and against the fake page in its tests.
 * No step here calls a model; `heal` is how the caller brings one in.
 */

export type ReplayStepStatus = 'hit' | 'healed' | 'model'

export type LocateStrategy = 'css' | 'xpath' | 'text'

/** How a target was found: by a strategy, or by the text of its row. */
export type LocatedVia = LocateStrategy | 'row'

export interface ReplayStepReport {
  index: number
  label: string
  status: ReplayStepStatus
  /** Which locator found the target on a hit. */
  via?: LocatedVia
}

export type ReplayStopReason =
  | 'needs_model'
  | 'needs_value'
  | 'failed'
  | 'dialog'
  | 'refused'

export interface ReplayOutcome {
  steps: ReplayStepReport[]
  completed: boolean
  stoppedAt?: {
    index: number
    reason: ReplayStopReason
    detail: string
    action: CachedAction
    /** For a dialog: the step was already done when it opened. */
    done?: boolean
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
  /** The row an element is in now; `css` is the selector that found it, if any. */
  row(
    backendNodeId: number,
    css: string | undefined,
    wanted: string | undefined,
  ): Promise<LiveRow>
  /** Elements like the recorded one in rows that say the recorded text. */
  rowTargets(bundle: LocatorBundle): Promise<{ id: number; row: number }[]>
  /**
   * Performs the action, on `backendNodeId` for targeted kinds. Calls `onInput`
   * right before it does something to the page; when that throws, nothing is done.
   */
  perform(
    action: CachedAction,
    backendNodeId?: number,
    onInput?: () => void,
  ): Promise<void>
  /** A fresh bundle for an element found by a fallback strategy. */
  capture(
    backendNodeId: number,
    identity: { role: string; name: string },
  ): Promise<LocatorBundle>
  /** Lets the page finish what the last action started (a load, a render). */
  settle(): Promise<void>
  /** Waits between attempts to find a target that has not rendered yet. */
  pause(ms: number): Promise<void>
  /**
   * Runs `work`, but returns as soon as the page has a JavaScript dialog open,
   * with a description of it. The page answers nothing until then.
   */
  untilDialog?<T>(
    work: () => Promise<T>,
  ): Promise<{ value: T } | { dialog: string }>
}

/** Thrown by `perform` for a step that must not run now; the message says why. */
export class ReplayRefusedError extends Error {
  override name = 'ReplayRefusedError'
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
   * Whether a step deletes, sends, pays or submits. A step recorded without the
   * text of its row is not replayed in a list when it, or what it leads to,
   * does. Without this every click counts.
   */
  commits?: (action: CachedAction) => boolean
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
/** Time for a list to redraw after its element was scrolled into view. */
const REDRAW_MS = 50

type Identity = { role: string; name: string }

type Located =
  | {
      ok: true
      backendNodeId: number
      via: LocatedVia
      identity: { role: string; name: string }
    }
  | { ok: false; reason: string }

function hasStrategy(bundle: LocatorBundle, strategy: LocateStrategy): boolean {
  if (strategy === 'css') return Boolean(bundle.css)
  if (strategy === 'xpath') return Boolean(bundle.xpath)
  return Boolean(bundle.text)
}

type Found = Extract<Located, { ok: true }> & {
  /** The selector found this element only. */
  alone: boolean
}

const quoted = (row: string) => (row ? `the row "${row}"` : 'another row')

/**
 * Whether the element at the recorded place is in the recorded row. Returns
 * what is wrong, or undefined when the step may go on.
 */
async function wrongRow(
  driver: ReplayDriver,
  bundle: LocatorBundle,
  found: Found,
  risky: boolean,
): Promise<string | undefined> {
  let live: LiveRow
  try {
    live = await driver.row(
      found.backendNodeId,
      found.via === 'css' ? bundle.css : undefined,
      bundle.row,
    )
  } catch {
    return bundle.row || risky
      ? 'the row this element is in could not be read'
      : undefined
  }
  if (live.pinned === 'id' && found.alone) return undefined
  const control = bundle.name || bundle.text || ''
  // Found by its text, or as one of several, it is not at the recorded place.
  const placed = found.alone && found.via !== 'text'
  const now =
    placed && live.text
      ? `${quoted(rowLabel(live.text, control))} is at that place now`
      : 'its place on the page has changed'
  if (!bundle.row) {
    if (!live.text || !risky) return undefined
    return `this step was recorded without noting which row it is for, and ${now}; use the row the task means`
  }
  if (risky && live.blank) return 'nothing in its text tells the rows apart'
  if (live.same && placed) {
    if (!risky) return undefined
    const targets = await driver.rowTargets(bundle)
    return new Set(targets.map((target) => target.row)).size > 1
      ? 'another row says the same'
      : undefined
  }
  if (live.pinned === 'attribute' && found.alone && !risky) return undefined
  return now
}

/**
 * Looks at the row once more right before a risky step: a list that redraws,
 * or scrolls the element into view, can put another row into the same element.
 */
async function rowChanged(
  driver: ReplayDriver,
  bundle: LocatorBundle,
  backendNodeId: number,
): Promise<string | undefined> {
  await driver.pause(REDRAW_MS)
  const live = await driver
    .row(backendNodeId, bundle.css, bundle.row)
    .catch(() => undefined)
  if (live?.same || live?.pinned === 'id') return undefined
  if (live && !bundle.row && !live.text) return undefined
  return 'the list changed just before this step; use the row the task means'
}

/** The target in the one row that says the recorded text, wherever it is. */
async function locateRow(
  driver: ReplayDriver,
  bundle: LocatorBundle,
  problem: string,
): Promise<Located> {
  const label = rowLabel(bundle.row, bundle.name || bundle.text || '')
  const meant = `this step is meant for ${quoted(label)}, but ${problem}`
  const targets = await driver.rowTargets(bundle)
  const matching: { id: number; row: number; identity: Identity }[] = []
  for (const target of targets) {
    const identity = await driver.identity(target.id)
    if (identity && matchesIdentity(bundle, identity)) {
      matching.push({ ...target, identity })
    }
  }
  const [only] = matching
  if (!only) {
    return { ok: false, reason: `${meant}, and no row has that text` }
  }
  const rows = new Set(matching.map((target) => target.row)).size
  if (rows > 1 || targets.length >= MAX_ROW_TARGETS) {
    return { ok: false, reason: `${meant}, and several rows have that text` }
  }
  if (matching.length > 1) {
    return {
      ok: false,
      reason: `${meant}, and the row with that text has several such elements`,
    }
  }
  return {
    ok: true,
    backendNodeId: only.id,
    via: 'row',
    identity: only.identity,
  }
}

/** One pass over the strategies; the first validated candidate wins. */
async function locateOnce(
  driver: ReplayDriver,
  bundle: LocatorBundle,
  risky: boolean,
): Promise<Located> {
  const url = await driver.currentUrl()
  if (!urlMatches(bundle.urlPattern, url)) {
    return {
      ok: false,
      reason: `the page is ${url ?? 'unknown'}, but the step was recorded on ${bundle.urlPattern}`,
    }
  }
  let seen = 0
  let found: Found | undefined
  for (const strategy of STRATEGIES) {
    if (found) break
    if (!hasStrategy(bundle, strategy)) continue
    const candidates = await driver.candidates(bundle, strategy)
    for (const backendNodeId of candidates) {
      seen++
      const identity = await driver.identity(backendNodeId)
      if (identity && matchesIdentity(bundle, identity)) {
        const alone = candidates.length === 1
        found = { ok: true, backendNodeId, via: strategy, identity, alone }
        break
      }
    }
  }
  if (found) {
    const problem = await wrongRow(driver, bundle, found, risky)
    if (!problem) return found
    return bundle.row
      ? locateRow(driver, bundle, problem)
      : { ok: false, reason: problem }
  }
  if (bundle.row) {
    return locateRow(driver, bundle, 'its place on the page has changed')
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
  risky = true,
): Promise<Located> {
  let last: Located = { ok: false, reason: 'not located' }
  for (let attempt = 0; attempt < Math.max(1, attempts); attempt++) {
    last = await locateOnce(driver, bundle, risky)
    if (last.ok) return last
    if (attempt < attempts - 1) await driver.pause(pauseMs)
  }
  return last
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Where a replay is, for when a dialog ends it from outside. */
interface ReplayRun {
  steps: ReplayStepReport[]
  index: number
  /** The current step's input went to the page. */
  acted: boolean
  /** The replay has returned; what still runs must not touch the page. */
  ended: boolean
}

/** Performs one step and waits for the page to settle; says why when it failed. */
async function performStep(
  driver: ReplayDriver,
  run: ReplayRun,
  action: CachedAction,
  backendNodeId?: number,
): Promise<{ reason: ReplayStopReason; detail: string } | undefined> {
  try {
    await driver.perform(action, backendNodeId, () => {
      if (run.ended) throw new Error('the replay has ended')
      run.acted = true
    })
    await driver.settle()
    return undefined
  } catch (error) {
    const refused = error instanceof ReplayRefusedError
    return { reason: refused ? 'refused' : 'failed', detail: errorText(error) }
  }
}

/** Performs a step on the element it was matched to; says why when it did not. */
async function actOnRow(
  driver: ReplayDriver,
  run: ReplayRun,
  action: CachedAction,
  backendNodeId: number,
  risky: boolean,
): Promise<{ reason: ReplayStopReason; detail: string } | undefined> {
  const changed =
    risky && action.locator
      ? await rowChanged(driver, action.locator, backendNodeId)
      : undefined
  if (changed) return { reason: 'needs_model', detail: changed }
  return performStep(driver, run, action, backendNodeId)
}

/** A step that types a value the cache does not hold (never stored, or a secret). */
function lacksValue(action: CachedAction): boolean {
  const needsValue =
    action.kind === 'fill' || action.kind === 'type' || action.kind === 'select'
  return (
    Boolean(action.secret) || (needsValue && typeof action.value !== 'string')
  )
}

const SUBMIT_KEY = /(^|\+)(enter|return|numpadenter|space| |delete|backspace)$/i

/**
 * Whether the wrong row at step `index` could delete, send, pay or submit
 * something: the step does so itself, the next key press does, or it picks (a
 * tick, a click that opens) what a later step does it to.
 */
function isRisky(
  actions: readonly CachedAction[],
  index: number,
  commits: (action: CachedAction) => boolean,
): boolean {
  const action = actions[index] as CachedAction
  const does = (step: CachedAction) => {
    if (step.kind !== 'click') return false
    // A button that says nothing (a bin icon) could do anything.
    const says = `${step.locator?.name ?? ''}${step.locator?.text ?? ''}`
    return !/\p{L}/u.test(says) || commits(step)
  }
  if (does(action)) return true
  const next = actions
    .slice(index + 1)
    .find((step) => step.kind !== 'type' && step.kind !== 'fill')
  if (next?.kind === 'press' && SUBMIT_KEY.test(next.key ?? '')) return true
  return (
    ['click', 'check', 'uncheck'].includes(action.kind) &&
    actions.slice(index + 1).some(does)
  )
}

/** Replays `actions` from `startAt`, reporting each step's cache status. */
export async function replayActions(
  actions: readonly CachedAction[],
  driver: ReplayDriver,
  options: ReplayOptions = {},
): Promise<ReplayOutcome> {
  const index = Math.max(0, options.startAt ?? 0)
  const run: ReplayRun = { steps: [], index, acted: false, ended: false }
  const work = () => replaySteps(actions, driver, options, run)
  const result = driver.untilDialog
    ? await driver.untilDialog(work)
    : { value: await work() }
  if ('value' in result) return result.value
  run.ended = true
  return {
    steps: [...run.steps],
    completed: false,
    stoppedAt: {
      index: run.index,
      reason: 'dialog',
      detail: result.dialog,
      action: actions[run.index] as CachedAction,
      done: run.acted,
    },
  }
}

async function replaySteps(
  actions: readonly CachedAction[],
  driver: ReplayDriver,
  options: ReplayOptions,
  run: ReplayRun,
): Promise<ReplayOutcome> {
  const { steps } = run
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

  for (let index = run.index; index < actions.length; index++) {
    if (run.ended) return { steps, completed: false }
    run.index = index
    run.acted = false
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
      const failed = await performStep(driver, run, action)
      if (failed) return stop(index, failed.reason, failed.detail)
      steps.push({ index, label, status: 'hit' })
      continue
    }

    if (!action.locator) {
      return stop(index, 'needs_model', 'the step has no recorded target')
    }
    const risky = isRisky(actions, index, options.commits ?? (() => true))
    const found = await locate(
      driver,
      action.locator,
      options.locateAttempts,
      options.pauseMs,
      risky,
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
              // The recorded row stays the one that is meant. Without one,
              // nothing says that this row is.
              .then((fresh) => ({ ...fresh, row: action.locator?.row }))
              .catch(() => undefined)
      const failed = await actOnRow(
        driver,
        run,
        action,
        found.backendNodeId,
        risky,
      )
      if (failed) return stop(index, failed.reason, failed.detail)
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
    const failed = await performStep(
      driver,
      run,
      rewritten,
      healed.backendNodeId,
    )
    if (failed) return stop(index, failed.reason, failed.detail)
    steps.push({ index, label: describeAction(rewritten), status: 'healed' })
    await options.onUpdate?.(index, rewritten, 'healed')
  }
  return { steps, completed: true }
}
