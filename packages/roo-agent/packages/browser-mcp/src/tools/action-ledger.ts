/**
 * The action ledger: notes of commit actions (place order, pay, send, post,
 * delete...) an agent started, so a retried step cannot do one twice.
 *
 *   act ─► classify target (act-commit-guard.ts)
 *          │ commit action?
 *          ├─► start(entry, once)      "started", written before the input
 *          │     ├─ already noted ─► refuse, unless repeat: true
 *          │     ├─ notes lost ────► refuse, unless repeat: true
 *          │     │                   (Full access: go on and say so)
 *          │     └─ not saved ─────► refuse: a retry could do it twice
 *          │                         (Full access, or the user said yes: keep
 *          │                         it in memory, go on)
 *          ├─► run the action
 *          └─► settle(done | unknown), or discard when it provably never ran
 *
 * Writing a note can take seconds (another Roo is saving), so the last look
 * right before the input decides: after Stop, on a tab closed meanwhile, or in
 * an access mode that became stricter, the action does not run and its note is
 * taken back.
 *
 * A retry can come after a failure, a crash or a server restart (runs resume),
 * so the server passes a ledger that persists to disk (apps/server
 * action-ledger-store.ts). Tools only see this interface; with no ledger in the
 * ToolContext, act behaves exactly as without the feature.
 */

/**
 * `started`: written before the input was dispatched; a crash or restart
 * leaves it here. `done`: the input went through without error. `unknown`: the
 * call failed after the input may have been dispatched.
 */
export type ActionLedgerStatus = 'started' | 'done' | 'unknown'

/**
 * Where a "Delete", "Reply" or "Confirm" button was, when the page address and
 * the label do not say which thing it is for. Texts are kept as hashes.
 */
export interface ActionPlace {
  /** The key without the thing: same page, same label. */
  group: string
  /** The blocks around the button, from the inside out. */
  around: string[]
  /** Its own thing in a list of things that each have this button, or ''. */
  self: string
  /** The other things of that list. */
  others: string[]
  /** What was open next to a lone "Delete" or "Reply". */
  shown?: ShownThing
}

export interface ShownThing {
  /** The numbers in the address that name it. */
  ids: string[]
  /** The words of its headings. */
  heads: string[]
  /** Its other texts. */
  texts: string[]
}

export interface ActionLedgerEntry {
  /** Owner of the note (`conversation:<id>`, `mcp:<session>`); notes never cross callers. */
  callerId: string
  /** origin + normalized label + scope fingerprint; see act-commit-guard.ts. */
  key: string
  /** The control's label as the page showed it (bounded), for the refusal text. */
  label: string
  /** Origin of the page the action ran on. */
  site: string
  /** The act kind that performed it (click, click_at, press). */
  kind: string
  status: ActionLedgerStatus
  /** Epoch ms when the action was written down. */
  startedAt: number
  /** Epoch ms of the last status change. */
  updatedAt: number
  /** Only for a button whose key alone cannot tell two things apart. */
  place?: ActionPlace
  /**
   * `thing`: a button that deletes something. `box`: the button of an "Are you
   * sure?" box about a delete, which is often the same for every thing.
   */
  removes?: 'thing' | 'box'
}

export type ActionLedgerStart = Omit<ActionLedgerEntry, 'status' | 'updatedAt'>

export interface ActionLedgerStartOptions {
  once?: boolean
  orInMemory?: boolean
  /**
   * Called instead of throwing ActionNotesLostError: the fresh note is then
   * written although an earlier one may have been lost.
   */
  onNotesLost?: () => void
  /** Stop: ends a wait to write the note, which is then not written. */
  signal?: AbortSignal
}

/**
 * Notes were lost (a damaged file), so an action without a note may still have
 * been done. Thrown instead of answering "no note".
 */
export class ActionNotesLostError extends Error {
  override name = 'ActionNotesLostError'
}

/**
 * Where commit actions are written down. Implementations must tolerate being
 * called concurrently. act runs an action only after `start` wrote it down;
 * a failure to record how it ended never fails the action.
 */
export interface ActionLedger {
  /**
   * The live (unexpired) note for this caller and key, if any. Throws
   * ActionNotesLostError when there is none but notes were lost. With `place`,
   * also a note of the same button on what may be the same thing.
   */
  find(
    callerId: string,
    key: string,
    place?: ActionPlace,
  ): Promise<ActionLedgerEntry | undefined>
  /**
   * Writes a fresh `started` note, replacing any earlier one for the key.
   * With `once`, an earlier live note is returned instead and nothing is
   * written; checking and writing are one step, so of two calls at the same
   * moment one gets the other's note. Throws ActionNotesLostError as `find`
   * does, unless `onNotesLost` is given, and when the note was not written;
   * with `orInMemory` it is then kept until this process ends or saving works
   * again, and the answer is 'in-memory'.
   */
  start(
    entry: ActionLedgerStart,
    options?: ActionLedgerStartOptions,
  ): Promise<ActionLedgerEntry | 'in-memory' | undefined>
  /** Records how the action ended. A note that is gone stays gone. */
  settle(
    callerId: string,
    key: string,
    status: Exclude<ActionLedgerStatus, 'started'>,
  ): Promise<void>
  /** Removes the note: the action provably never dispatched any input. */
  discard(callerId: string, key: string): Promise<void>
}

/** How long a note blocks a repeat. A task resumed later than this starts fresh. */
export const ACTION_LEDGER_TTL_MS = 24 * 60 * 60 * 1000
/** Upper bound on stored notes; the oldest go first past it. */
export const ACTION_LEDGER_MAX_ENTRIES = 5_000

export interface MemoryActionLedgerOptions {
  ttlMs?: number
  maxEntries?: number
  now?: () => number
  /** When notes were lost, if they were; matters for one `ttlMs`. */
  notesLostAt?: number
}

/**
 * The ledger kept in memory: what tests use, and the state the server's file
 * ledger loads into and persists from. Expired notes are invisible to `find`
 * and dropped by `entries()`.
 */
export class MemoryActionLedger implements ActionLedger {
  private readonly notes = new Map<string, ActionLedgerEntry>()
  private readonly ttlMs: number
  private readonly maxEntries: number
  private readonly now: () => number
  private readonly lostAt: number | undefined

  constructor(
    initial: Iterable<ActionLedgerEntry> = [],
    options: MemoryActionLedgerOptions = {},
  ) {
    this.ttlMs = options.ttlMs ?? ACTION_LEDGER_TTL_MS
    this.maxEntries = options.maxEntries ?? ACTION_LEDGER_MAX_ENTRIES
    this.now = options.now ?? Date.now
    this.lostAt = options.notesLostAt
    for (const entry of initial) {
      this.notes.set(noteId(entry.callerId, entry.key), { ...entry })
    }
    this.prune()
  }

  async find(
    callerId: string,
    key: string,
    place?: ActionPlace,
  ): Promise<ActionLedgerEntry | undefined> {
    return this.lookUp(callerId, key, place)
  }

  async start(
    entry: ActionLedgerStart,
    { once = false, onNotesLost }: ActionLedgerStartOptions = {},
  ): Promise<ActionLedgerEntry | undefined> {
    const prior = once
      ? this.lookUp(entry.callerId, entry.key, entry.place, onNotesLost)
      : undefined
    if (prior && !this.asksAboutAnother(entry, prior)) return prior
    const id = noteId(entry.callerId, entry.key)
    // Re-inserting moves the note to the end, so the size cap drops the oldest.
    this.notes.delete(id)
    this.notes.set(id, {
      ...entry,
      status: 'started',
      updatedAt: entry.startedAt,
    })
    this.prune()
    return undefined
  }

  async settle(
    callerId: string,
    key: string,
    status: Exclude<ActionLedgerStatus, 'started'>,
  ): Promise<void> {
    const entry = this.notes.get(noteId(callerId, key))
    if (!entry) return
    entry.status = status
    entry.updatedAt = this.now()
  }

  async discard(callerId: string, key: string): Promise<void> {
    this.notes.delete(noteId(callerId, key))
  }

  /** Every live note, oldest first (what a persistent ledger writes out). */
  entries(): ActionLedgerEntry[] {
    this.prune()
    return [...this.notes.values()].map((entry) => ({ ...entry }))
  }

  /** When notes were lost, while the lost ones would still be live. */
  notesLostAt(): number | undefined {
    if (this.lostAt === undefined) return undefined
    return this.now() - this.lostAt > this.ttlMs ? undefined : this.lostAt
  }

  private lookUp(
    callerId: string,
    key: string,
    place?: ActionPlace,
    onNotesLost?: () => void,
  ): ActionLedgerEntry | undefined {
    const entry = this.notes.get(noteId(callerId, key))
    if (entry && !this.expired(entry)) return { ...entry }
    const similar = place && this.maybeSameThing(callerId, place)
    if (similar) return { ...similar }
    if (this.notesLostAt() !== undefined) {
      if (!onNotesLost) {
        throw new ActionNotesLostError('Notes of earlier actions were lost.')
      }
      onNotesLost()
    }
    return undefined
  }

  /**
   * Whether the same "Yes, delete it" is about the next thing: another delete
   * was started after the box was last answered, and that opened it again.
   */
  private asksAboutAnother(
    { callerId, site, removes }: ActionLedgerStart,
    prior: ActionLedgerEntry,
  ): boolean {
    if (removes !== 'box' || prior.status !== 'done') return false
    const notes = [...this.notes.values()]
    const at = notes.findIndex(
      (note) => note.callerId === callerId && note.key === prior.key,
    )
    return notes
      .slice(at + 1)
      .some(
        (note) =>
          note.callerId === callerId &&
          note.site === site &&
          note.removes === 'thing' &&
          note.status === 'done',
      )
  }

  private maybeSameThing(
    callerId: string,
    place: ActionPlace,
  ): ActionLedgerEntry | undefined {
    const group = [...this.notes.values()].filter(
      (note) =>
        note.callerId === callerId &&
        !this.expired(note) &&
        // A note without a place has the group itself as its key.
        (note.place?.group ?? note.key) === place.group,
    )
    // While the last try is unconfirmed the page may still move on by itself.
    const confirmed = group.at(-1)?.status === 'done'
    return group.find(
      (note) =>
        !note.place ||
        !(
          areTwoThings(place, note.place) ||
          (confirmed && showOther(place.shown, note.place.shown))
        ),
    )
  }

  private expired(entry: ActionLedgerEntry): boolean {
    return this.now() - entry.startedAt > this.ttlMs
  }

  private prune(): void {
    for (const [id, entry] of this.notes) {
      if (this.expired(entry)) this.notes.delete(id)
    }
    const excess = this.notes.size - this.maxEntries
    if (excess <= 0) return
    let dropped = 0
    for (const id of this.notes.keys()) {
      if (dropped++ >= excess) break
      this.notes.delete(id)
    }
  }
}

/**
 * Whether two buttons certainly belong to two things: a page showed both at
 * the same moment. A text that merely changed proves nothing, because after a
 * failed attempt the same thing can look different.
 */
function areTwoThings(a: ActionPlace, b: ActionPlace): boolean {
  if (a.around.includes(b.self) || b.around.includes(a.self)) return false
  return (
    a.around.some((block) => b.others.includes(block)) ||
    b.around.some((block) => a.others.includes(block))
  )
}

/**
 * Whether two different things were open: the address names another number, or
 * (it stays the same on some sites) the heading is another one. In both cases
 * the text must have changed as well, not only gained a message.
 */
function showOther(a?: ShownThing, b?: ShownThing): boolean {
  if (!a || !b || !eachHasOwn(a.texts, b.texts)) return false
  if (a.ids.length > 0 && b.ids.length > 0) return eachHasOwn(a.ids, b.ids)
  return a.ids.length === b.ids.length && eachHasOwn(a.heads, b.heads)
}

function eachHasOwn(a: string[], b: string[]): boolean {
  return a.some((x) => !b.includes(x)) && b.some((x) => !a.includes(x))
}

function noteId(callerId: string, key: string): string {
  return `${callerId}\u0000${key}`
}

/** Narrows untrusted JSON (a ledger file) to a well-formed entry. */
export function isActionLedgerEntry(
  value: unknown,
): value is ActionLedgerEntry {
  if (typeof value !== 'object' || value === null) return false
  const entry = value as Record<string, unknown>
  return (
    typeof entry.callerId === 'string' &&
    typeof entry.key === 'string' &&
    typeof entry.label === 'string' &&
    typeof entry.site === 'string' &&
    typeof entry.kind === 'string' &&
    (entry.status === 'started' ||
      entry.status === 'done' ||
      entry.status === 'unknown') &&
    typeof entry.startedAt === 'number' &&
    Number.isFinite(entry.startedAt) &&
    typeof entry.updatedAt === 'number' &&
    Number.isFinite(entry.updatedAt) &&
    (entry.place === undefined || isActionPlace(entry.place))
  )
}

function isActionPlace(value: unknown): value is ActionPlace {
  if (typeof value !== 'object' || value === null) return false
  const place = value as Record<string, unknown>
  const areTexts = (list: unknown) =>
    Array.isArray(list) && list.every((item) => typeof item === 'string')
  return (
    typeof place.group === 'string' &&
    typeof place.self === 'string' &&
    areTexts(place.around) &&
    areTexts(place.others) &&
    (place.shown === undefined || isShownThing(place.shown, areTexts))
  )
}

function isShownThing(
  value: unknown,
  areTexts: (list: unknown) => boolean,
): boolean {
  if (typeof value !== 'object' || value === null) return false
  const shown = value as Record<string, unknown>
  return areTexts(shown.ids) && areTexts(shown.heads) && areTexts(shown.texts)
}
