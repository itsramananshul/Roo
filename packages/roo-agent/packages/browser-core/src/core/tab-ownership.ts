/**
 * Tab ownership: which agent may drive which browser tab.
 *
 * Roo runs several agents against one browser at once (chat runs, scheduled
 * runs, ACP CLIs, external MCP clients). Without bookkeeping any of them can
 * click in the user's own tabs or in a tab another run is working in. This
 * registry records a claim per Chrome tab id (stable across renderer swaps):
 *
 *   - a caller claims every tab it opens, popups its own actions open included
 *     (browser-mcp tab-guard.ts tells those from tabs the user opens);
 *   - the user hands a tab over by starting a run on it or attaching it to the
 *     message (`grantedTabIds` on the caller), or by pressing Done on a step
 *     the agent asked them to do there (`handOver`); it stays usable for that
 *     chat in later messages too, until the chat gives it back, the tab closes
 *     or the user hands it to another one (`keepHandOver`);
 *   - with Full access every tab of the user may be driven; a claim made only
 *     for that is dropped and is the user's again outside Full access;
 *   - `release` gives a tab back to the user, `handoff` gives it back with a
 *     note that the result is there for the user to look at or finish.
 *
 * Unclaimed tabs, released or handed-off tabs and tabs whose owner is no longer
 * live belong to the user. Reading a tab is never restricted here; the policy
 * applies to tools that change a page (see `checkDrive`).
 */

export interface TabCaller {
  /** Stable owner identity, e.g. `conversation:<id>` or `mcp:<session>`. */
  readonly id: string
  /**
   * The session handle this call's reply will give an MCP client that has none
   * yet. Its claims carry it, so `adopt` can find them once it is passed back.
   */
  readonly newHandle?: string
  /** Short human label shown to other agents, e.g. "chat run" or "MCP client". */
  readonly label: string
  /** Chrome tab ids the user handed to this caller for the current turn. */
  readonly grantedTabIds?: readonly number[]
  /** When the user handed them over. */
  readonly grantedAt?: number
  /**
   * Full access: the user's own tabs need no hand-over. Tabs another agent is
   * still working in stay off limits.
   */
  readonly fullAccess?: boolean
  /**
   * The tab this caller's task started on (the chat's browser-context tab),
   * when there is one. It is this caller's "current page", whatever tab the
   * user or another agent has in front right now.
   */
  readonly contextTabId?: number
}

export type TabMark = 'handoff' | 'released'

export interface TabClaim {
  ownerId: string
  label: string
  claimedAt: number
  lastUsedAt: number
  /** Set for a caller that was only just given its handle (TabCaller.newHandle). */
  handle?: string
  /** Set when the user handed the tab over, so the user may be in it too. */
  handedOver?: true
  /**
   * Set when the user handed the tab to another chat while a run of the owner
   * was going on (its start): the claim ends with that run.
   */
  handedOnInRun?: number
  /** Set when the claim exists only because the caller had Full access. */
  fullAccess?: true
  /** Set when the owner gave the tab back; the tab is the user's again. */
  mark?: TabMark
  markedAt?: number
}

export type TabOwnerView =
  | { kind: 'you'; claim: TabClaim }
  | { kind: 'user'; claim?: TabClaim; handedToYou?: true }
  | { kind: 'agent'; claim: TabClaim }

export type ShowDecision =
  | { ok: true }
  | { ok: false; reason: 'other-agent'; claim: TabClaim }
  | { ok: false; reason: 'user-tab' }

export type DriveDecision =
  | { ok: true; claimed: boolean }
  | { ok: false; reason: 'other-agent'; claim: TabClaim }
  | { ok: false; reason: 'user-tab'; claim?: TabClaim }

/** A conversation's run that is going on now, as the liveness probe sees it. */
export interface OwnerRun {
  startedAt: number
  /** True while a tool call of the run is running or its question is open. */
  isBusy(): boolean
  /** True while it waits for the user, whose answer may be about any tab. */
  isAsking(): boolean
}

/**
 * How long a claim held by a caller without a liveness probe (an external MCP
 * session) stays authoritative after its last tool call. Those clients never
 * say goodbye, and a dead client must not lock a tab forever. Conversation
 * owners are probed instead; for them it only applies to a tab left over from
 * an earlier run (see `isLive`).
 */
export const IDLE_CLAIM_EXPIRY_MS = 30 * 60_000

/**
 * How long after an action the page may still open a popup for it (it asks its
 * server first). Chromium lets a click open one for as long.
 */
export const LATE_POPUP_MS = 5_000

/** A time a caller acted in a tab, with LATE_POPUP_MS after it. */
interface ActionSpan {
  callerId: string
  from: number
  until: number
  /** Actions in it that are still going on. */
  running: number
}

interface CloseGrant {
  callerId: string
  url?: string
  runStartedAt?: number
}

export class TabOwnership {
  private readonly claims = new Map<number, TabClaim>()
  /**
   * User tabs the user approved closing (ask_user approval with
   * `close_pages`), per tab: the caller allowed to close it, the address it
   * showed then, and the run that asked. One close each, and only in that run
   * while the tab still shows that address.
   */
  private readonly closeGrants = new Map<number, CloseGrant>()
  /** When agents acted in each tab's page, oldest first. */
  private readonly actions = new Map<number, ActionSpan[]>()
  /**
   * Each owner's latest hand-back of a tab, kept when another owner claims
   * the tab, so the same run still cannot take back what it gave away.
   */
  private readonly handedBack = new Map<number, Map<string, number>>()
  /** The owner the user last handed each tab to, by message or attachment. */
  private readonly handedTo = new Map<number, string>()
  private readonly replacedListeners = new Set<
    (fromTabId: number, toTabId: number) => void
  >()
  private liveness:
    | ((ownerId: string) => OwnerRun | boolean | undefined)
    | undefined

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * Installs the server's probe for owner liveness (for example "this
   * conversation has a running run"). Returning undefined falls back to the
   * idle expiry; returning the run lets a tab from an earlier run go idle.
   */
  setLivenessProbe(
    probe: (ownerId: string) => OwnerRun | boolean | undefined,
  ): void {
    this.liveness = probe
  }

  get(tabId: number): TabClaim | undefined {
    return this.claims.get(tabId)
  }

  /** Records `caller` as the owner of `tabId`, replacing any previous claim. */
  claim(tabId: number, caller: TabCaller): TabClaim {
    const at = this.now()
    const claim: TabClaim = {
      ownerId: caller.id,
      label: caller.label,
      claimedAt: at,
      lastUsedAt: at,
      ...(caller.newHandle && { handle: caller.newHandle }),
    }
    this.claims.set(tabId, claim)
    return claim
  }

  /**
   * Moves the tabs claimed by the call that handed out `handle` to the client
   * that now identifies itself with it. Without this a client was locked out
   * of the tab its first call opened, as if another agent had it.
   */
  adopt(handle: string, caller: TabCaller): void {
    for (const [tabId, claim] of this.claims) {
      if (claim.handle !== handle) continue
      const previousOwner = claim.ownerId
      claim.ownerId = caller.id
      claim.handle = undefined
      const handedBack = this.handedBack.get(tabId)
      const markedAt = handedBack?.get(previousOwner)
      if (handedBack && markedAt !== undefined) {
        handedBack.delete(previousOwner)
        handedBack.set(
          caller.id,
          Math.max(markedAt, handedBack.get(caller.id) ?? 0),
        )
      }
    }
  }

  /**
   * True while the owner should still be treated as working in its tabs.
   *
   * A tab the owner's current run has used stays its own for that whole run,
   * however long the run thinks, works elsewhere or waits for the user. Only a
   * tab left over from an earlier run goes idle, and not while the run has a
   * tool call or a question open, which may be about that very tab.
   */
  isLive(claim: TabClaim): boolean {
    if (claim.mark || this.isHandedOn(claim)) return false
    const run = this.liveness?.(claim.ownerId)
    if (typeof run === 'boolean') return run
    if (this.now() - claim.lastUsedAt < IDLE_CLAIM_EXPIRY_MS) return true
    if (!run) return false
    return claim.lastUsedAt >= run.startedAt || run.isBusy()
  }

  /**
   * True while `claim` keeps `caller` out of the tab. The user sending the tab
   * along beats a claim the owner's current run has not used itself: that run
   * only had the tab in an earlier turn, and is at work somewhere else. A call
   * that does use the tab notes so when it begins. An outside client has no
   * runs, so there the later of its last use and the hand-over wins.
   */
  private blocks(
    claim: TabClaim,
    tabId: number,
    caller: TabCaller | undefined,
  ): boolean {
    if (caller && claim.ownerId === caller.id) return false
    if (!this.isLive(claim)) return false
    if (!this.grantedByUser(tabId, caller)) return true
    const run = this.liveness?.(claim.ownerId)
    if (typeof run === 'object') {
      return claim.lastUsedAt >= run.startedAt || run.isAsking()
    }
    return run !== undefined || claim.lastUsedAt >= (caller?.grantedAt ?? 0)
  }

  /** Whether the user handed `tabId` to this caller (the context tab counts). */
  private grantedByUser(tabId: number, caller: TabCaller | undefined): boolean {
    return Boolean(
      caller?.grantedTabIds?.includes(tabId) || caller?.contextTabId === tabId,
    )
  }

  /**
   * Whether the user handed `tabId` to this caller, now or in an earlier
   * message. An earlier one says nothing about a tab another agent has.
   */
  private handedByUser(tabId: number, caller: TabCaller | undefined): boolean {
    return (
      this.grantedByUser(tabId, caller) ||
      (caller !== undefined && this.handedTo.get(tabId) === caller.id)
    )
  }

  /** Whether the run in which the user handed the tab on is over. */
  private isHandedOn(claim: TabClaim): boolean {
    return (
      claim.handedOnInRun !== undefined &&
      claim.handedOnInRun !== this.runStartedAt(claim.ownerId)
    )
  }

  /** Whether `claim` still makes the tab `caller`'s own. */
  private owns(claim: TabClaim, caller: TabCaller): boolean {
    return (
      !claim.mark &&
      claim.ownerId === caller.id &&
      (!claim.fullAccess || caller.fullAccess === true) &&
      !this.isHandedOn(claim)
    )
  }

  /** Notes that `caller` used a tab it owns, also when it only read it. */
  touch(tabId: number, callerId: string): void {
    const claim = this.claims.get(tabId)
    if (claim && !claim.mark && claim.ownerId === callerId) {
      claim.lastUsedAt = this.now()
    }
  }

  /** How `caller` should see the tab in listings. */
  view(tabId: number, caller: TabCaller | undefined): TabOwnerView {
    const claim = this.claims.get(tabId)
    const user: TabOwnerView = {
      kind: 'user',
      claim,
      ...(this.handedByUser(tabId, caller) && { handedToYou: true }),
    }
    if (!claim || claim.mark) return user
    if (caller && this.owns(claim, caller)) {
      return { kind: 'you', claim }
    }
    return this.blocks(claim, tabId, caller) ? { kind: 'agent', claim } : user
  }

  /**
   * True when another owner than `caller` holds `tabId` and is still working
   * in it. Such a tab is off limits to `caller` for anything beyond reading:
   * driving, showing, grouping, closing, or attributing its events (dialogs,
   * downloads, popups) to `caller`.
   */
  heldByOther(tabId: number, caller: TabCaller | undefined): boolean {
    const claim = this.claims.get(tabId)
    if (!claim || claim.mark) return false
    if (caller && claim.ownerId === caller.id) return false
    return this.blocks(claim, tabId, caller)
  }

  /** The tab `callerId` used most recently among those it still owns. */
  lastUsedBy(
    callerId: string,
    isOpen?: (tabId: number) => boolean,
  ): number | undefined {
    let best: { tabId: number; at: number } | undefined
    for (const [tabId, claim] of this.claims) {
      if (claim.ownerId !== callerId || claim.mark) continue
      if (this.isHandedOn(claim)) continue
      if (isOpen && !isOpen(tabId)) continue
      if (!best || claim.lastUsedAt >= best.at) {
        best = { tabId, at: claim.lastUsedAt }
      }
    }
    return best?.tabId
  }

  /**
   * Notes that `caller` starts acting in the tab's page (a click, typing).
   * Returns what to call once that is done.
   */
  startAction(tabId: number, callerId: string): () => void {
    const at = this.now()
    const spans = this.actions.get(tabId) ?? []
    this.actions.set(tabId, spans)
    const last = spans.findLast((span) => span.callerId === callerId)
    const span =
      last && (last.running > 0 || at <= last.until)
        ? last
        : { callerId, from: at, until: at, running: 0 }
    if (span !== last) spans.push(span)
    span.running++
    return () => {
      span.running--
      span.until = this.now() + LATE_POPUP_MS
    }
  }

  /** Whether `caller` was acting in the tab's page at `at`, or just before. */
  actedAt(tabId: number, callerId: string, at: number): boolean {
    return (this.actions.get(tabId) ?? []).some(
      (span) =>
        span.callerId === callerId &&
        at >= span.from &&
        (span.running > 0 || at <= span.until),
    )
  }

  /** Whether `caller` opened `tabId` itself and the user never handed it over. */
  openedBy(tabId: number, caller: TabCaller): boolean {
    const claim = this.claims.get(tabId)
    return (
      claim?.ownerId === caller.id &&
      !claim.mark &&
      !claim.handedOver &&
      !claim.fullAccess &&
      !this.grantedByUser(tabId, caller)
    )
  }

  /**
   * Decides whether `caller` may change `tabId`, claiming it when the user
   * handed it over.
   */
  checkDrive(tabId: number, caller: TabCaller): DriveDecision {
    const claim = this.claims.get(tabId)
    if (claim && this.owns(claim, caller)) {
      if (claim.fullAccess && this.handedByUser(tabId, caller)) {
        claim.handedOver = true
        delete claim.fullAccess
      }
      claim.lastUsedAt = this.now()
      return { ok: true, claimed: false }
    }
    const heldByOther =
      claim && !claim.mark && this.blocks(claim, tabId, caller)
    if (heldByOther) return { ok: false, reason: 'other-agent', claim }

    const handed = this.handedByUser(tabId, caller)
    if (caller.fullAccess) {
      const next = this.claim(tabId, caller)
      if (handed) next.handedOver = true
      else next.fullAccess = true
      return { ok: true, claimed: true }
    }
    if (handed) {
      const markedAt =
        this.handedBack.get(tabId)?.get(caller.id) ??
        (claim?.mark && claim.ownerId === caller.id
          ? claim.markedAt
          : undefined)
      const startedAt =
        markedAt !== undefined ? this.runStartedAt(caller.id) : undefined
      if (
        markedAt !== undefined &&
        startedAt !== undefined &&
        markedAt >= startedAt
      ) {
        // The grant came before the caller handed the tab back in this run.
        return { ok: false, reason: 'user-tab', claim }
      }
      this.claim(tabId, caller).handedOver = true
      return { ok: true, claimed: true }
    }
    return { ok: false, reason: 'user-tab', ...(claim && { claim }) }
  }

  /**
   * The user did a step in `tabId` for `caller` and gives it back to go on
   * there, also when `caller` had handed it off for that. A tab another agent
   * is working in stays with that agent.
   */
  handOver(tabId: number, caller: TabCaller): boolean {
    if (this.heldByOther(tabId, caller)) return false
    this.renewGrant(tabId, caller.id)
    if (this.handedTo.get(tabId) !== caller.id) this.handedTo.delete(tabId)
    const claim = this.claims.get(tabId)
    if (
      claim &&
      !claim.mark &&
      !claim.fullAccess &&
      claim.ownerId === caller.id
    ) {
      claim.lastUsedAt = this.now()
    } else {
      this.claim(tabId, caller).handedOver = true
    }
    return true
  }

  /**
   * The user sent a message from `tabId`, or with it attached. The tab stays
   * usable for that chat in its later messages, which may come from elsewhere.
   * The chat that had it before keeps it only while its run works there.
   */
  keepHandOver(tabId: number, callerId: string): void {
    this.handedTo.set(tabId, callerId)
    const claim = this.claims.get(tabId)
    if (!claim?.handedOver || claim.mark) return
    if (claim.ownerId === callerId) {
      delete claim.handedOnInRun
      return
    }
    claim.handedOnInRun ??= this.runStartedAt(claim.ownerId)
    if (claim.handedOnInRun === undefined) this.claims.delete(tabId)
  }

  /** Whether some chat was handed the tab, and still has it for that. */
  isHandedOver(tabId: number): boolean {
    return this.handedTo.has(tabId)
  }

  /**
   * The user sent the tab along again, after `callerId` may have handed it
   * back in this very run: the new grant counts, not the old give-back.
   */
  renewGrant(tabId: number, callerId: string): void {
    this.handedBack.get(tabId)?.delete(callerId)
    const claim = this.claims.get(tabId)
    if (claim?.mark && claim.ownerId === callerId) claim.markedAt = undefined
  }

  private runStartedAt(ownerId: string): number | undefined {
    if (!this.liveness) return undefined
    try {
      const live = this.liveness(ownerId)
      return typeof live === 'object' && live !== null
        ? live.startedAt
        : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Whether `caller` may bring `tabId` in front of the user. Showing is not
   * driving, so nothing is claimed: the caller's own tabs (including one it
   * handed off as a result), tabs the user handed over to it and popups of its
   * own tabs qualify; the user's other tabs and other agents' tabs do not.
   */
  checkShow(
    tabId: number,
    caller: TabCaller,
    openerTabId?: number,
  ): ShowDecision {
    const claim = this.claims.get(tabId)
    if (
      claim?.ownerId === caller.id &&
      claim.mark !== 'released' &&
      (!claim.fullAccess ||
        caller.fullAccess === true ||
        this.handedByUser(tabId, caller))
    ) {
      return { ok: true }
    }
    if (claim && !claim.mark && this.blocks(claim, tabId, caller)) {
      return { ok: false, reason: 'other-agent', claim }
    }
    if (this.handedByUser(tabId, caller)) return { ok: true }
    const opener =
      openerTabId === undefined ? undefined : this.claims.get(openerTabId)
    if (!claim && opener?.ownerId === caller.id && !opener.mark) {
      return { ok: true }
    }
    return { ok: false, reason: 'user-tab' }
  }

  /** Gives a tab back to the user. Only its current owner may mark it. */
  mark(tabId: number, caller: TabCaller, mark: TabMark): boolean {
    const claim = this.claims.get(tabId)
    if (!claim || claim.ownerId !== caller.id || claim.mark) return false
    const at = this.now()
    claim.mark = mark
    claim.markedAt = at
    if (this.handedTo.get(tabId) === caller.id) this.handedTo.delete(tabId)
    let handedBack = this.handedBack.get(tabId)
    if (!handedBack) {
      handedBack = new Map()
      this.handedBack.set(tabId, handedBack)
    }
    handedBack.set(caller.id, at)
    return true
  }

  /** Tabs `caller` currently owns (unmarked claims). */
  ownedBy(callerId: string): number[] {
    return [...this.claims]
      .filter(
        ([, claim]) =>
          claim.ownerId === callerId && !claim.mark && !this.isHandedOn(claim),
      )
      .map(([tabId]) => tabId)
  }

  /**
   * Records that the user approved `callerId` closing these tabs. Closing is
   * the only thing a grant allows: driving a user tab still needs a hand-over.
   */
  grantClose(
    tabIds: Iterable<number | { tabId: number; url?: string }>,
    callerId: string,
  ): void {
    let runStartedAt: number | undefined
    if (this.liveness) {
      try {
        const live = this.liveness(callerId)
        if (typeof live === 'object' && live !== null) {
          runStartedAt = live.startedAt
        }
      } catch {}
      // An approval must belong to a live run; one without a run would
      // outlive the run that asked for it.
      if (runStartedAt === undefined) return
    }
    for (const tab of tabIds) {
      const tabId = typeof tab === 'number' ? tab : tab.tabId
      const url = typeof tab === 'number' ? undefined : tab.url
      this.closeGrants.set(tabId, {
        callerId,
        ...(url !== undefined && { url }),
        ...(runStartedAt !== undefined && { runStartedAt }),
      })
    }
  }

  /**
   * Whether `caller` may close `tabId`: its own tab, one the user handed over,
   * or one the user approved closing. Uses up nothing, so a tool that closes
   * several tabs at once can check them all first.
   */
  mayClose(tabId: number, caller: TabCaller, currentUrl?: string): boolean {
    const claim = this.claims.get(tabId)
    if (claim && this.owns(claim, caller)) return true
    if (this.heldByOther(tabId, caller)) return false
    const granted =
      caller.fullAccess === true || this.handedByUser(tabId, caller)
    const entry = this.closeGrants.get(tabId)
    if (!entry) return granted
    if (entry.callerId !== caller.id) return granted
    if (!this.closeGrantAllows(entry, caller.id, currentUrl)) {
      this.closeGrants.delete(tabId)
      return granted
    }
    return true
  }

  /** Uses up `caller`'s approval to close `tabId`; false when it has none. */
  takeCloseGrant(
    tabId: number,
    caller: TabCaller,
    currentUrl?: string,
  ): boolean {
    const entry = this.closeGrants.get(tabId)
    if (!entry || entry.callerId !== caller.id) return false
    if (!this.closeGrantAllows(entry, caller.id, currentUrl)) {
      this.closeGrants.delete(tabId)
      return false
    }
    this.closeGrants.delete(tabId)
    return true
  }

  private closeGrantAllows(
    entry: CloseGrant,
    callerId: string,
    currentUrl: string | undefined,
  ): boolean {
    if (entry.callerId !== callerId) return false
    if (entry.url !== undefined && entry.url !== currentUrl) return false
    if (entry.runStartedAt !== undefined && this.liveness) {
      let live: OwnerRun | boolean | undefined
      try {
        live = this.liveness(callerId)
      } catch {
        return false
      }
      if (typeof live === 'object' && live !== null) {
        return live.startedAt === entry.runStartedAt
      }
      return live === true
    }
    return true
  }

  /** A chat left Full access: claims made only for it are gone. */
  endFullAccess(ownerId: string): void {
    for (const [tabId, claim] of this.claims) {
      if (claim.ownerId === ownerId && claim.fullAccess) {
        this.claims.delete(tabId)
      }
    }
  }

  /** Ends unused close approvals of a caller whose run just finished. */
  clearCloseGrants(callerId: string): void {
    for (const [tabId, entry] of this.closeGrants) {
      if (entry.callerId === callerId) this.closeGrants.delete(tabId)
    }
  }

  /**
   * The browser replaced a tab under a new id (a discarded or prerendered tab
   * reloads as a new Chrome tab id). Its claim, close grant, hand-over,
   * hand-back and action spans follow it. Unknown old ids change nothing, and
   * an existing claim on the new id that is at least as strong stays, as does
   * another caller's close grant.
   */
  replaceTab(fromTabId: number, toTabId: number): void {
    if (fromTabId === toTabId) return
    this.moveRecords(fromTabId, toTabId)
    for (const listener of [...this.replacedListeners]) {
      listener(fromTabId, toTabId)
    }
  }

  /** Tells about each tab the browser gives a new id. Returns the unsubscribe. */
  onReplaced(
    listener: (fromTabId: number, toTabId: number) => void,
  ): () => void {
    this.replacedListeners.add(listener)
    return () => {
      this.replacedListeners.delete(listener)
    }
  }

  private moveRecords(fromTabId: number, toTabId: number): void {
    const claim = this.claims.get(fromTabId)
    const grant = this.closeGrants.get(fromTabId)
    const handedBack = this.handedBack.get(fromTabId)
    const handedTo = this.handedTo.get(fromTabId)
    const spans = this.actions.get(fromTabId)
    if (handedTo !== undefined) {
      this.handedTo.delete(fromTabId)
      if (!this.handedTo.has(toTabId)) this.handedTo.set(toTabId, handedTo)
    }
    if (claim) {
      this.claims.delete(fromTabId)
      const existing = this.claims.get(toTabId)
      if (!existing || claimStrength(claim) > claimStrength(existing)) {
        this.claims.set(toTabId, claim)
      }
    }
    if (grant) {
      this.closeGrants.delete(fromTabId)
      const existing = this.closeGrants.get(toTabId)
      if (!existing || existing.callerId === grant.callerId) {
        this.closeGrants.set(toTabId, grant)
      }
    }
    if (handedBack) {
      this.handedBack.delete(fromTabId)
      const existing = this.handedBack.get(toTabId)
      if (!existing) {
        this.handedBack.set(toTabId, handedBack)
      } else {
        for (const [ownerId, at] of handedBack) {
          existing.set(ownerId, Math.max(existing.get(ownerId) ?? 0, at))
        }
      }
    }
    if (spans) {
      this.actions.delete(fromTabId)
      const existing = this.actions.get(toTabId)
      if (existing) existing.push(...spans)
      else this.actions.set(toTabId, spans)
    }
  }

  /** Drops the claim of a closed tab. */
  forget(tabId: number): void {
    this.claims.delete(tabId)
    this.closeGrants.delete(tabId)
    this.actions.delete(tabId)
    this.handedBack.delete(tabId)
    this.handedTo.delete(tabId)
  }

  /** Drops claims for tabs that no longer exist. */
  retainOnly(liveTabIds: Iterable<number>): void {
    const live = new Set(liveTabIds)
    for (const tabId of this.claims.keys()) {
      if (!live.has(tabId)) this.claims.delete(tabId)
    }
    for (const tabId of this.closeGrants.keys()) {
      if (!live.has(tabId)) this.closeGrants.delete(tabId)
    }
    for (const tabId of this.actions.keys()) {
      if (!live.has(tabId)) this.actions.delete(tabId)
    }
    for (const tabId of this.handedBack.keys()) {
      if (!live.has(tabId)) this.handedBack.delete(tabId)
    }
    for (const tabId of this.handedTo.keys()) {
      if (!live.has(tabId)) this.handedTo.delete(tabId)
    }
  }
}

/** How much a claim says about a tab; a replacement keeps the stronger one. */
function claimStrength(claim: TabClaim): number {
  if (claim.mark) return claim.mark === 'handoff' ? 1 : 0
  if (claim.fullAccess) return 2
  if (claim.handedOver) return 3
  return 4
}

/** One-line owner label for tab listings. */
export function describeOwner(view: TabOwnerView): string {
  switch (view.kind) {
    case 'you':
      return 'yours'
    case 'agent':
      return `in use by another agent (${view.claim.label})`
    case 'user':
      if (view.claim?.mark === 'handoff') return 'user (handed off)'
      if (view.handedToYou) return 'user (handed to you)'
      return 'user'
  }
}

const registries = new WeakMap<object, TabOwnership>()

/**
 * The ownership registry shared by everything driving one browser
 * connection. Keyed by the connection object, so per-call proxies of a
 * BrowserSession (the server wraps it to trace created pages) share it.
 */
export function tabOwnershipOf(session: object): TabOwnership {
  const key =
    ((session as { protocol?: unknown }).protocol as object | undefined) ??
    session
  let registry = registries.get(key)
  if (!registry) {
    registry = new TabOwnership()
    registries.set(key, registry)
  }
  return registry
}
