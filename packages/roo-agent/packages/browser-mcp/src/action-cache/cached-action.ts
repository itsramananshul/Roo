import { createHash } from 'node:crypto'
import { describeLocator, type LocatorBundle } from './locator'

/**
 * One replayable step of a cached run: what to do, where, and with what.
 *
 * The server stores these per scope (a playbook, or a scheduled task) in
 * step order. `value` is the text for fill/type/select; it is null with
 * `secret: true` when the field held a password, code or card number, which
 * is never stored, so replay stops there and lets the model (or the user)
 * supply it.
 */
export type CachedActionKind =
  | 'navigate'
  | 'click'
  | 'fill'
  | 'type'
  | 'select'
  | 'check'
  | 'uncheck'
  | 'hover'
  | 'focus'
  | 'press'

export const CACHED_ACTION_KINDS: readonly CachedActionKind[] = [
  'navigate',
  'click',
  'fill',
  'type',
  'select',
  'check',
  'uncheck',
  'hover',
  'focus',
  'press',
]

/** Kinds that act on one element and therefore carry a locator. */
export const TARGETED_KINDS: ReadonlySet<CachedActionKind> = new Set([
  'click',
  'fill',
  'select',
  'check',
  'uncheck',
  'hover',
  'focus',
])

export interface CachedAction {
  kind: CachedActionKind
  locator?: LocatorBundle
  value?: string | null
  secret?: boolean
  url?: string
  key?: string
  /** For fill: adds to what the field holds instead of replacing it. */
  append?: boolean
  /**
   * For focus: only gives the element the keyboard for the typing or key press
   * that follows. What has it already keeps it, so the target may be a wrapper
   * that cannot be focused itself, around the field that is.
   */
  forKeys?: boolean
}

/** The instruction a step stands for, written the way a person reads it. */
export function describeAction(action: CachedAction): string {
  const target = action.locator ? describeLocator(action.locator) : ''
  const value = action.secret ? '[ask the user]' : (action.value ?? '')
  switch (action.kind) {
    case 'navigate':
      return `Go to ${action.url ?? ''}`
    case 'click':
      return `Click ${target}`
    case 'fill':
      return action.append
        ? `Add "${value}" to ${target}`
        : `Type "${value}" into ${target}`
    case 'type':
      return `Type "${value}"`
    case 'select':
      return `Choose "${value}" in ${target}`
    case 'check':
      return `Check ${target}`
    case 'uncheck':
      return `Uncheck ${target}`
    case 'hover':
      return `Hover over ${target}`
    case 'focus':
      return `Focus ${target}`
    case 'press':
      return `Press ${action.key ?? ''}`
  }
}

/**
 * The cache key of one step: the scope it belongs to, its position, what it
 * does (kind, target identity, key or URL) and the page shape it runs on.
 * The model that produced the step is deliberately not part of the key: the
 * same playbook replays from the same cache whichever model runs it. Typed
 * values are not part of it either, so editing a value updates the entry
 * rather than orphaning it.
 */
export function cacheKey(
  scope: string,
  stepIndex: number,
  action: CachedAction,
): string {
  const identity = [
    scope,
    String(stepIndex),
    action.kind,
    action.locator?.role ?? '',
    action.locator?.name ?? '',
    action.locator?.urlPattern ?? '',
    action.kind === 'navigate' ? (action.url ?? '') : '',
    action.kind === 'press' ? (action.key ?? '') : '',
  ]
  return createHash('sha256').update(identity.join('\u0000')).digest('hex')
}

/**
 * Version stamp of what a scope's cache was recorded against: for a
 * playbook, its Markdown steps. When the steps change, entries stamped with
 * the old version are invalid and are dropped before the next run records
 * fresh ones.
 */
export function scopeVersion(source: string): string {
  return createHash('sha256')
    .update(source.replace(/\s+/g, ' ').trim())
    .digest('hex')
    .slice(0, 16)
}
