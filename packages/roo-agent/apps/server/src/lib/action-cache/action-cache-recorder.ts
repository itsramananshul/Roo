/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Records a playbook or scheduled run into the action cache.
 *
 *   playbook_run / scheduled turn -> begin(conversation, scope, version)
 *   dispatch sets ctx.captureLocators -> act reports locator bundles
 *   action-cache effect -> observe(call) -> CachedActions -> store.putStep
 *
 * Recording state is in memory and keyed by conversation: it describes the
 * run in progress, not anything that must survive a restart (a restarted run
 * simply records again). A step the cache cannot express (a coordinate click,
 * a drag, work in a second tab) abandons the recording and drops the scope,
 * because a replay that silently skipped it would leave the page in the
 * wrong state. Every value passes the credential guard before it is stored.
 */

import {
  type CachedAction,
  scopeVersion,
} from '@roo/browser-mcp/action-cache/cached-action'
import type { LocatorBundle } from '@roo/browser-mcp/action-cache/locator'
import { logger } from '../logger'
import { redactSecrets } from '../memory/credential-guard'
import {
  isSensitiveFieldLabel,
  looksLikeTypedSecret,
  normalizeToolName,
  redactUrl,
} from '../playbooks/playbook-recorder'
import { type ActionCacheStore, dbActionCacheStore } from './action-cache-store'

export interface RecordingScope {
  scope: string
  version: string
}

interface Recording extends RecordingScope {
  nextIndex: number
  /** The page the run acts on; acting on another page abandons the recording. */
  page?: number
  /** Old entries are replaced on the first recorded step, not before. */
  cleared: boolean
}

/** One finished browser-tool call as the dispatcher saw it. */
export interface ObservedCall {
  toolName: string
  args: Record<string, unknown>
  structured: unknown
  isError: boolean
}

/** act kinds the cache cannot replay faithfully; they abandon a recording. */
const UNCACHEABLE_ACT_KINDS = new Set([
  'click_at',
  'type_at',
  'hover_at',
  'drag',
  'drag_at',
])
/** Conversations tracked at once; the oldest is forgotten past this. */
const MAX_TRACKED_CONVERSATIONS = 500

function setBounded<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > MAX_TRACKED_CONVERSATIONS) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

/** Look-only and harmless calls that need no step. */
const IGNORED_ACT_KINDS = new Set(['scroll'])

export function playbookScope(
  playbookId: string,
  steps: string,
): RecordingScope {
  return { scope: `playbook:${playbookId}`, version: scopeVersion(steps) }
}

/** A scheduled task is identified by its task text (the job's query). */
export function scheduleScope(taskText: string): RecordingScope {
  return { scope: `schedule:${scopeVersion(taskText)}`, version: '' }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/** A bundle with any secret-shaped label or text redacted. */
function cleanLocator(locator: LocatorBundle): LocatorBundle {
  return {
    ...locator,
    name: redactSecrets(locator.name),
    ...(locator.text !== undefined && { text: redactSecrets(locator.text) }),
  }
}

/**
 * Applies the credential guard to one action: a value typed into a password,
 * code or card field, or one that looks like a secret, is replaced by
 * `secret: true` so replay hands that step back to the model or the user.
 */
export function redactCachedAction(action: CachedAction): CachedAction {
  const locator = action.locator ? cleanLocator(action.locator) : undefined
  const out: CachedAction = { ...action, ...(locator && { locator }) }
  if (action.kind === 'navigate' && action.url) {
    const url = redactUrl(action.url)
    if (url !== action.url) return { ...out, url, secret: true }
    return out
  }
  if (typeof action.value === 'string') {
    const sensitive =
      locator?.sensitive === true ||
      isSensitiveFieldLabel(locator?.name ?? '') ||
      (action.kind !== 'select' && looksLikeTypedSecret(action.value))
    if (sensitive) return { ...out, value: null, secret: true }
  }
  return out
}

/**
 * Turns one browser-tool call into cache steps. Returns null when the call
 * cannot be cached (the recording must stop), [] when it needs no step.
 */
export function actionsFromCall(call: ObservedCall): CachedAction[] | null {
  const name = normalizeToolName(call.toolName)
  const args = call.args
  if (name === 'navigate') {
    const url = str(args.url)
    if ((str(args.action) ?? 'url') !== 'url' || !url) return null
    return [{ kind: 'navigate', url }]
  }
  if (name === 'tabs') {
    // Opening the run's tab at a URL is the same as navigating the replay page there.
    const url = str(args.url)
    return str(args.action) === 'new' && url ? [{ kind: 'navigate', url }] : []
  }
  return name === 'act' ? actActions(call) : []
}

function actActions(call: ObservedCall): CachedAction[] | null {
  const args = call.args
  const kind = str(args.kind) ?? ''
  if (IGNORED_ACT_KINDS.has(kind)) return []
  if (UNCACHEABLE_ACT_KINDS.has(kind) || args.mark !== undefined) return null
  if (kind === 'press') return [{ kind: 'press', key: str(args.key) ?? '' }]
  if (kind === 'type') return [{ kind: 'type', value: str(args.text) ?? '' }]

  const locators = asRecord(asRecord(call.structured).locators) as Record<
    string,
    LocatorBundle
  >
  if (kind === 'fill' && Array.isArray(args.fields)) {
    const out: CachedAction[] = []
    for (const field of args.fields as Array<{ ref: string; value: string }>) {
      const locator = locators[field.ref]
      if (!locator) return null
      out.push({ kind: 'fill', locator, value: field.value })
    }
    return out
  }
  const ref = str(args.ref)
  const locator = ref ? locators[ref] : undefined
  if (!locator) return null
  return targetedAction(kind, locator, args)
}

function targetedAction(
  kind: string,
  locator: LocatorBundle,
  args: Record<string, unknown>,
): CachedAction[] | null {
  switch (kind) {
    case 'click': {
      // Right clicks and double clicks are not part of the cached vocabulary.
      const plain =
        (!args.button || args.button === 'left') &&
        (args.clickCount === undefined || args.clickCount === 1)
      return plain ? [{ kind: 'click', locator }] : null
    }
    case 'fill':
    case 'select':
      return [{ kind, locator, value: str(args.value) ?? '' }]
    case 'check':
    case 'uncheck':
    case 'hover':
    case 'focus':
      return [{ kind, locator }]
    default:
      return null
  }
}

export class ActionCacheRecorder {
  private readonly recordings = new Map<string, Recording>()
  /** Scheduled conversations and the scope their task maps to. */
  private readonly scheduled = new Map<string, RecordingScope>()

  constructor(private readonly store: ActionCacheStore = dbActionCacheStore) {}

  /** Starts recording a conversation's browser actions into `scope`. */
  begin(conversationId: string, scope: RecordingScope): void {
    setBounded(this.recordings, conversationId, {
      ...scope,
      nextIndex: 0,
      cleared: false,
    })
  }

  /**
   * Continues a recording from a step a replay stopped at: the model does
   * that step (and any after it) itself, and they are written in place.
   */
  resumeAt(conversationId: string, scope: RecordingScope, index: number): void {
    setBounded(this.recordings, conversationId, {
      ...scope,
      nextIndex: index,
      cleared: true,
    })
  }

  stop(conversationId: string): void {
    this.recordings.delete(conversationId)
  }

  isRecording(conversationId: string | undefined): boolean {
    return conversationId !== undefined && this.recordings.has(conversationId)
  }

  markScheduled(conversationId: string, scope: RecordingScope): void {
    setBounded(this.scheduled, conversationId, scope)
  }

  scheduledScope(
    conversationId: string | undefined,
  ): RecordingScope | undefined {
    return conversationId === undefined
      ? undefined
      : this.scheduled.get(conversationId)
  }

  forget(conversationId: string): void {
    this.recordings.delete(conversationId)
    this.scheduled.delete(conversationId)
  }

  /**
   * Records one finished call. Returns the step indexes written, or null
   * when nothing was recorded.
   */
  async observe(
    conversationId: string,
    call: ObservedCall,
  ): Promise<number[] | null> {
    const recording = this.recordings.get(conversationId)
    if (!recording || call.isError) return null
    const page = typeof call.args.page === 'number' ? call.args.page : undefined
    const actions = actionsFromCall(call)
    const otherPage =
      page !== undefined &&
      recording.page !== undefined &&
      page !== recording.page &&
      normalizeToolName(call.toolName) !== 'tabs'
    if (actions === null || otherPage) {
      await this.abandon(conversationId, recording, call.toolName)
      return null
    }
    if (actions.length === 0) return null
    if (page !== undefined && recording.page === undefined) {
      recording.page = page
    }
    if (!recording.cleared) {
      await this.store.deleteScope(recording.scope)
      recording.cleared = true
    }
    const written: number[] = []
    for (const action of actions) {
      const index = recording.nextIndex++
      await this.store.putStep(
        recording.scope,
        recording.version,
        index,
        redactCachedAction(action),
        'model',
      )
      written.push(index)
    }
    return written
  }

  private async abandon(
    conversationId: string,
    recording: Recording,
    toolName: string,
  ): Promise<void> {
    this.recordings.delete(conversationId)
    // A partial sequence would replay into the wrong state; keep none.
    if (recording.cleared) await this.store.deleteScope(recording.scope)
    logger.info('Action cache recording abandoned', {
      scope: recording.scope,
      tool: toolName,
    })
  }
}

/** The server's one recorder; dispatch, playbook tools and chat share it. */
export const actionCacheRecorder = new ActionCacheRecorder()

/**
 * Called when a scheduled task's turn starts. Marks the conversation as that
 * task's run; with a cache it returns a context line telling the agent to
 * replay first, otherwise it starts recording this run.
 */
export async function beginScheduledActionCache(
  conversationId: string,
  taskText: string,
  deps: { store?: ActionCacheStore; recorder?: ActionCacheRecorder } = {},
): Promise<string | undefined> {
  const store = deps.store ?? dbActionCacheStore
  const recorder = deps.recorder ?? actionCacheRecorder
  const scope = scheduleScope(taskText)
  recorder.markScheduled(conversationId, scope)
  const cached = (await store.entries(scope.scope, scope.version)).length
  if (cached === 0) {
    recorder.begin(conversationId, scope)
    return undefined
  }
  return `This scheduled task has ${cached} cached browser actions from an earlier run. Call playbook_replay with no name and the run's page first; it repeats them without re-planning and stops if a step needs you.`
}
