/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Records a playbook or scheduled run into the action cache.
 *
 *   a run starts                  -> start(conversation): RequestRecording
 *   playbook_run / scheduled turn -> recording.begin(scope)
 *   dispatch sets ctx.captureLocators -> act reports locator bundles
 *   action-cache effect -> recording.observe(call) -> steps kept in memory
 *   the request is finished       -> finish(recording, complete) -> store
 *
 * Steps reach the store only when the request they belong to is complete. A
 * replay reports success after the last stored step, so half a task (a Stop,
 * a failure) must never be stored, nor take the place of a whole one.
 * A step the cache cannot express (a coordinate click, a drag, an upload, work
 * in a second tab) abandons the recording for the same reason. Every value passes
 * the credential guard before it is kept.
 */

import {
  type CachedAction,
  scopeVersion,
} from '@roo/browser-mcp/action-cache/cached-action'
import {
  FOCUSED_LOCATOR,
  type LocatorBundle,
} from '@roo/browser-mcp/action-cache/locator'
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

interface Draft extends RecordingScope {
  /** Step index of `steps[0]`; the stored steps before it stay. */
  from: number
  steps: CachedAction[]
  /** The page the run acts on; acting on another page abandons the recording. */
  page?: number
  /** Replay asked the model for one step only and would go on after it. */
  oneStep?: boolean
  /** Stored steps after these stay: a replay went on with them. */
  keepRest?: boolean
  /** The new way cannot be replayed, so the stored steps are out of date. */
  obsolete?: boolean
  /** A step that was skipped without an action; remove it when complete. */
  skippable?: boolean
  /** Set when the skipped step is removed instead of rewritten. */
  removeStep?: number
}

/** One finished browser-tool call as the dispatcher saw it. */
export interface ObservedCall {
  toolName: string
  args: Record<string, unknown>
  structured: unknown
  isError: boolean
  /** The tool declares it only reads. */
  readOnly?: boolean
}

/**
 * Tools that may change something, but nothing a replay has to repeat on the
 * page. Any other tool that is not read-only abandons a recording.
 */
const NO_STEP_TOOLS = new Set([
  // They start, replay or save the recording itself.
  'playbook_run',
  'playbook_replay',
  'playbook_save',
  // They work outside the page.
  'python',
  'code_check',
  'plot',
  'sandbox_write',
  'sandbox_exec',
  'watch_page',
  'tab_groups',
  'windows',
  // They look at the page, or clear a banner that is not part of the task.
  'crawl',
  'performance',
  'video',
  'emulate',
  'consent_dismiss',
])
/** What a tool that can also act is asked for when it only looks. */
const LOOK_ACTIONS = new Set([
  'list',
  'status',
  'read',
  'inspect',
  'wait',
  'screenshot',
  'zoom',
])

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

/**
 * The page a call acted on; tabs(new) reports it in its result. A page named
 * in that call is not the one it opened, so it does not count.
 */
export function pageOfCall(call: ObservedCall): number | undefined {
  const opensPage =
    normalizeToolName(call.toolName) === 'tabs' && call.args.action === 'new'
  if (!opensPage && typeof call.args.page === 'number') return call.args.page
  const page = asRecord(call.structured).page
  if (typeof page === 'number') return page
  const pageId = asRecord(page).pageId
  return typeof pageId === 'number' ? pageId : undefined
}

/** A bundle with any secret-shaped label or text redacted. */
function cleanLocator(locator: LocatorBundle): LocatorBundle {
  return {
    ...locator,
    name: redactSecrets(locator.name),
    ...(locator.text !== undefined && { text: redactSecrets(locator.text) }),
    ...(locator.row !== undefined && { row: redactSecrets(locator.row) }),
  }
}

/**
 * True when redactUrl blanks something in the address. It also writes a
 * harmless address its own way ("https://x.test" gets a final slash), which
 * is no reason to withhold the step.
 */
function holdsCredential(address: string): boolean {
  const written = URL.canParse(address) ? new URL(address).toString() : address
  return redactUrl(address) !== written || redactSecrets(address) !== address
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
    return holdsCredential(action.url)
      ? { ...out, url: redactUrl(action.url), secret: true }
      : out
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
  if (name === 'act') return actActions(call)
  // An upload, a script, a form filled from a document: without it a replay
  // would go on to submit something else than the run did.
  const needsNoStep =
    call.readOnly ||
    NO_STEP_TOOLS.has(name) ||
    LOOK_ACTIONS.has(str(args.action) ?? '')
  return needsNoStep ? [] : null
}

function actActions(call: ObservedCall): CachedAction[] | null {
  const args = call.args
  const kind = str(args.kind) ?? ''
  if (IGNORED_ACT_KINDS.has(kind)) return []
  if (UNCACHEABLE_ACT_KINDS.has(kind) || args.mark !== undefined) return null

  const locators = asRecord(asRecord(call.structured).locators) as Record<
    string,
    LocatorBundle
  >
  if (kind === 'fill' && Array.isArray(args.fields) && args.fields.length) {
    const out: CachedAction[] = []
    for (const field of args.fields as Array<{ ref: string; value: string }>) {
      const locator = locators[field.ref]
      if (!locator) return null
      out.push(fillStep(locator, field.value, args))
    }
    return out
  }
  const ref = str(args.ref)
  const locator = ref ? locators[ref] : undefined
  if (kind === 'press' || kind === 'type') {
    const keys = keysAction(kind, args, locators[FOCUSED_LOCATOR], locator)
    // Without a locator the keys went to whatever had focus, as in a replay.
    return locator ? [{ kind: 'focus', locator, forKeys: true }, keys] : [keys]
  }
  if (!locator) return null
  return targetedAction(kind, locator, args)
}

function fillStep(
  locator: LocatorBundle,
  value: string,
  args: Record<string, unknown>,
): CachedAction {
  const append = args.clear === false && { append: true }
  return { kind: 'fill', locator, value, ...append }
}

/**
 * Text or a key, without what went into a password, code or card field, or was
 * meant to (`target`, the ref). Text is also left out when it is not known
 * which field got it.
 */
function keysAction(
  kind: 'press' | 'type',
  args: Record<string, unknown>,
  field: LocatorBundle | undefined,
  target: LocatorBundle | undefined,
): CachedAction {
  const secret = [field, target].some(
    (it) => it && (it.sensitive === true || isSensitiveFieldLabel(it.name)),
  )
  if (kind === 'press') {
    const key = str(args.key) ?? ''
    if (!secret || !/^(shift\+)?.$/iu.test(key)) return { kind, key }
  } else if (field && !secret) {
    return { kind, value: str(args.text) ?? '' }
  }
  return { kind: 'type', value: null, secret: true }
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
      return [fillStep(locator, str(args.value) ?? '', args)]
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

/**
 * What is recorded for one request of the user. Tool calls hold on to the
 * object they started under: once it is closed, a call that is still
 * unwinding (after Stop, for one) can no longer record into a later request.
 */
export class RequestRecording {
  /** Set when the agent's last turn ended with the task still open. */
  unfinished = false
  private active: Draft | undefined
  private held: Draft[] = []
  /** Scopes this request may not record from the start (again). */
  private readonly refused = new Set<string>()
  private closed = false

  constructor(
    readonly conversationId: string,
    /** Takes the mark of a recording an earlier request left half done. */
    private readonly takeCutOff: (scope: string) => boolean,
  ) {}

  get isRecording(): boolean {
    return this.active !== undefined
  }

  /**
   * Records the request's browser actions into `scope` from its first step.
   * False when that would not give the whole task: it is already under way.
   */
  begin({ scope, version }: RecordingScope): boolean {
    if (this.closed || this.refused.has(scope)) return false
    const known = [...this.held, ...(this.active ? [this.active] : [])].some(
      (draft) => draft.scope === scope && draft.steps.length > 0,
    )
    if (known || this.takeCutOff(scope)) {
      // Asked for again halfway or for a second go: the two look the same.
      this.drop(scope)
      return false
    }
    this.hold()
    this.active = { scope, version, from: 0, steps: [] }
    return true
  }

  /** A replay of `scope` from `startAt` takes over from the model. */
  replay(scope: string, startAt: number): void {
    const draft = this.active
    if (draft?.scope === scope) {
      this.active = undefined
      const done = draft.steps.length
      // The model's steps fill the gap exactly: they replace those only.
      if (done > 0 && draft.from + done === startAt) {
        this.held.push({ ...draft, keepRest: true })
      } else if (done === 0 && draft.skippable && draft.from + 1 === startAt) {
        // The step no longer applies and the model went straight on.
        this.held.push({ ...draft, removeStep: draft.from })
      }
    }
    this.hold()
    // Its stored steps are still in use, so they are not out of date.
    this.held = this.held.filter(
      (each) => each.scope !== scope || !each.obsolete,
    )
  }

  /**
   * Records from a step a replay stopped at: the model does that step (and
   * any after it) itself, and they replace the stored ones. `oneStep` is for
   * a step after which the replay itself is to continue.
   */
  resumeAt(
    { scope, version }: RecordingScope,
    index: number,
    options: { oneStep?: boolean; skippable?: boolean } = {},
  ): void {
    if (this.closed || this.refused.has(scope)) return
    this.active = { scope, version, from: index, steps: [], ...options }
  }

  /** Keeps one finished call. Returns the step indexes, or null for none. */
  observe(call: ObservedCall): number[] | null {
    const draft = this.active
    if (!draft || call.isError) return null
    const tabs = normalizeToolName(call.toolName) === 'tabs'
    const page =
      tabs && call.args.action !== 'new' ? undefined : pageOfCall(call)
    const actions = actionsFromCall(call)
    const otherPage =
      page !== undefined && draft.page !== undefined && page !== draft.page
    if (actions === null || otherPage) {
      this.abandon(draft, call.toolName)
      return null
    }
    if (actions.length === 0) return null
    draft.page ??= page
    return actions.map(
      (action) => draft.from + draft.steps.push(redactCachedAction(action)) - 1,
    )
  }

  /**
   * Another message of the user joined the running turn. Its steps cannot be
   * told from the task's, so nothing more is recorded.
   */
  mixIn(): string[] {
    const cutOff = this.active?.steps.length ? [this.active.scope] : []
    this.active = undefined
    this.closed = true
    return cutOff
  }

  /** Forgets what was recorded for `scope`; its owner may be gone. */
  drop(scope: string): void {
    if (this.active?.scope === scope) this.active = undefined
    this.held = this.held.filter((draft) => draft.scope !== scope)
    this.refused.add(scope)
  }

  /** Ends the recording and hands over what it holds, in order. */
  close(): Draft[] {
    this.hold()
    this.closed = true
    return this.held.splice(0)
  }

  private hold(): void {
    if (this.active?.steps.length) this.held.push(this.active)
    this.active = undefined
  }

  private abandon(draft: Draft, toolName: string): void {
    this.drop(draft.scope)
    // A partial sequence would replay into the wrong state; keep none.
    this.held.push({ ...draft, steps: [], obsolete: true })
    logger.info('Action cache recording abandoned', {
      scope: draft.scope,
      tool: toolName,
    })
  }
}

export class ActionCacheRecorder {
  /** The recording of each conversation's request in progress. */
  private readonly live = new Map<string, RequestRecording>()
  /** Scheduled conversations and the scope their task maps to. */
  private readonly scheduled = new Map<string, RecordingScope>()
  /**
   * Scopes whose first recording was cut off, by conversation. "Go on" makes
   * the agent do the rest, which must not be recorded as the whole task.
   */
  private readonly cutOff = new Map<string, Set<string>>()

  constructor(private readonly store: ActionCacheStore = dbActionCacheStore) {}

  /** Opens the recording of a new request in a conversation. */
  start(conversationId: string): RequestRecording {
    this.live.get(conversationId)?.close()
    const recording = new RequestRecording(
      conversationId,
      (scope) => this.cutOff.get(conversationId)?.delete(scope) ?? false,
    )
    this.live.set(conversationId, recording)
    return recording
  }

  current(conversationId: string | undefined): RequestRecording | undefined {
    return conversationId === undefined
      ? undefined
      : this.live.get(conversationId)
  }

  isRecording(conversationId: string | undefined): boolean {
    return this.current(conversationId)?.isRecording ?? false
  }

  /** Another message joined the turn; see RequestRecording.mixIn. */
  mixIn(conversationId: string): void {
    const cutOff = this.live.get(conversationId)?.mixIn() ?? []
    this.markCutOff(conversationId, cutOff)
  }

  /**
   * Ends a request's recording. Only a complete one changes the store;
   * otherwise the steps of an earlier run stay as they were.
   */
  async finish(recording: RequestRecording, complete: boolean): Promise<void> {
    const { conversationId } = recording
    if (this.live.get(conversationId) === recording) {
      this.live.delete(conversationId)
    }
    const drafts = recording.close()
    if (!complete) {
      this.markCutOff(
        conversationId,
        drafts.filter((draft) => draft.from === 0).map((draft) => draft.scope),
      )
      return
    }
    for (const [index, draft] of drafts.entries()) {
      if (draft.obsolete) {
        await this.store.deleteScope(draft.scope)
        continue
      }
      if (draft.removeStep !== undefined) {
        await this.store.removeStep(
          draft.scope,
          draft.version,
          draft.removeStep,
        )
        // Earlier removals shift the stored steps later drafts refer to.
        for (const later of drafts.slice(index + 1)) {
          if (later.scope !== draft.scope || later.version !== draft.version)
            continue
          if (later.removeStep !== undefined) {
            if (later.removeStep > draft.removeStep) later.removeStep -= 1
          } else if (later.from > draft.removeStep) {
            later.from -= 1
          }
        }
        continue
      }
      await this.store.writeSteps(
        draft.scope,
        draft.version,
        draft.from,
        draft.steps,
        {
          keepRest:
            draft.keepRest || (draft.oneStep && draft.steps.length === 1),
        },
      )
    }
  }

  /** Deletes the steps of a playbook or task that no longer exists. */
  async deleteScope(scope: string): Promise<void> {
    for (const recording of this.live.values()) recording.drop(scope)
    await this.store.deleteScope(scope)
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

  private markCutOff(conversationId: string, scopes: string[]): void {
    if (scopes.length === 0) return
    const known = this.cutOff.get(conversationId) ?? []
    setBounded(this.cutOff, conversationId, new Set([...known, ...scopes]))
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
  const recording = recorder.current(conversationId)
  const scope = scheduleScope(taskText)
  recorder.markScheduled(conversationId, scope)
  const cached = (await store.entries(scope.scope, scope.version)).length
  if (cached === 0) {
    recording?.begin(scope)
    return undefined
  }
  return `This scheduled task has ${cached} cached browser actions from an earlier run. Call playbook_replay with no name and the run's page first; it repeats them without re-planning and stops if a step needs you.`
}
