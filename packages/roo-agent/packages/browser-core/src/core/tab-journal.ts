/**
 * What agents and the user have done in one tab, and from that who caused a
 * download in it.
 *
 *   input an agent sent  ─┐
 *   input the page saw   ─┼─> who asked for this address ─> who caused this
 *   scripts agents sent  ─┘   (link, script, form...)        download
 *
 * A file of the agent may be deleted, and one of the user must not. So the
 * rule is, for the page a download came from:
 *
 *   the agent had no part in it                   -> the user's
 *   the user had no part in it, however long ago  -> the agent's
 *   both, and his click led to this download      -> the user's
 *   both                                          -> not clear
 *
 * To have a part in a page is to have opened it, or to have clicked, typed
 * or run a script in it. The page reports every real click and key
 * (page-reports.ts); one that matches no input an agent has sent is his.
 * While nothing is reported, he may have done something.
 *
 * Times are epoch milliseconds. This class only keeps the books: it sends
 * nothing and has no timers.
 */

export type Cause =
  | { by: 'user' }
  /** Surely: the user had no part in the page. */
  | { by: 'agent'; agentId: string }
  /** The user or this agent. */
  | {
      by: 'unclear'
      agentId: string
      /**
       * `direct`: the agent itself followed a link to it or sent the tab
       * there, but in a page the user had a part in. `likely`: the agent was
       * the last to do something there, just before.
       */
      agentDid?: 'direct' | 'likely'
    }

export type InputKind = 'pointerdown' | 'pointerup' | 'keydown' | 'keyup'

/** A real input event, as the page saw it. */
export interface InputReport {
  kind: InputKind | 'click' | 'contextmenu'
  /** By the page's clock, which is this computer's too. */
  at: number
  /** Tells the documents in a tab apart. */
  document: string
  /** Where in the tab, for a pointer in the main frame. */
  point?: { x: number; y: number }
  /** The address of the link or picture that was clicked. */
  link?: string
  /** A click on something that looks as if it does something. */
  onControl?: boolean
}

export interface PageRequest {
  /**
   * How it became known: from the page's `navigate` event, from the browser,
   * or as a new tab or window the page opens.
   */
  via: 'page' | 'browser' | 'open'
  url: string
  frameId?: string
  /** By the page's clock; only for `via: 'page'`. */
  at?: number
  document?: string
  /**
   * The browser says that a real click or key on this very link did it, or
   * for `via: 'browser'` only that it was a link or a form.
   */
  direct?: boolean
  /** The page asked to save it, so it never becomes a new document. */
  save?: boolean
}

export interface DownloadStart {
  url: string
  frameId?: string
  at: number
  /** False when it is in a frame whose input is not reported. */
  watched?: boolean
}

export interface DownloadCause {
  cause: Cause
  /**
   * Set where all that speaks for the user is that he clicked this last: it
   * is only his if that click did something at all.
   */
  onlyFor?: InputReport
}

/** What a tab was opened for, and by whom. */
export interface Opening {
  /** Who asked for the tab. */
  cause: Cause
  /** The same, for a file it was opened on. */
  causeOfFile?: Cause
  url?: string
}

/**
 * What a page asks for this soon after an input is because of it. For agents
 * it is shorter, so that a slow download of the user that happens to begin
 * just then is not taken for the agent's.
 */
const AT_ONCE_MS = { user: 100, agent: 25 }

/** The browser follows a clicked link in this time, even when it is busy. */
const FOLLOW_LINK_MS = 1_000

/** A page answers a click in about this time; browsers assume the same. */
const ANSWER_MS = 5_000

/** What an agent did last is likely the reason for this long. */
const LIKELY_MS = 60_000

/** Clocks and events of different processes are this far apart at most. */
const LAG_MS = 150
const INPUT_LAG_MS = 50

/** A navigation begins this soon after it was asked for. */
const NAVIGATION_MS = 3_000

const KEEP_MS = 10 * 60_000
const KEEP_ENTRIES = 300

interface Act {
  agentId: string
  from: number
  until: number
}

interface SentInput extends Act {
  kind: InputKind
  point?: { x: number; y: number }
  taken?: boolean
}

interface SeenInput extends InputReport {
  seenAt: number
  sent?: SentInput
}

/** Somebody's part in a page, as far as it is known. */
interface Finding {
  by: Cause['by']
  agentId?: string
  /** Seen, and not only concluded from who was in the page. */
  direct?: boolean
  agentDid?: 'likely'
  onlyFor?: SeenInput
}

interface Request {
  via: 'page' | 'browser' | 'command' | 'opening'
  /** Absent for a reload, or going back or forward. */
  url?: string
  /** For a command without an address. */
  kind?: NavigationKind
  frameId?: string
  at: number
  seenAt: number
  document?: string
  direct?: boolean
  save?: boolean
  page: TabDocument
  /** The last input before it, in the same document where that is known. */
  after?: SeenInput
  /** Once it is settled; see findingOf. */
  finding?: Finding
  /** The browser and the page both report most requests. */
  confirmed?: boolean
  navigation?: Navigation
  used?: boolean
}

export type NavigationKind = 'other' | 'history' | 'reload'

interface Navigation {
  url: string
  frameId: string
  at: number
  kind: NavigationKind
  page: TabDocument
  /** The command or the opening of the tab that it carries out. */
  order?: Request
  finding?: Finding
}

/** A document of the main frame, from its first moment to the next one's. */
interface TabDocument {
  from: number
  loader: Finding | Navigation
  /** Parts in it that are not in the lists any more. */
  his?: boolean
  agentId?: string
}

const HIS: Finding = { by: 'user' }

export class TabJournal {
  private sent: SentInput[] = []
  private inputs: SeenInput[] = []
  private acts: Act[] = []
  private requests: Request[] = []
  private navigations: Navigation[] = []
  private pages: TabDocument[]
  private blind: { from: number; until: number }[] = []
  /** The reports were ended on purpose, not lost. */
  private quiet = false
  /** Parts in pages that are forgotten. */
  private readonly before: { his: boolean; agentId?: string } = { his: false }
  /** An agent has left a script for every later page of this tab. */
  private staying: string | undefined
  private readonly agents = new Map<string, number>()
  private readonly openedOn: Request | undefined

  constructor(
    private readonly mainFrameId: string,
    /** Who opened the tab, or who it belonged to when the journal began. */
    opening: Opening,
    private readonly now: () => number = Date.now,
  ) {
    const { cause, causeOfFile = cause, url } = opening
    const page = { from: now(), loader: toFinding(cause) }
    this.pages = [page]
    if (cause.by === 'user') return
    this.agents.set(cause.agentId, now())
    this.openedOn = {
      via: 'opening',
      url,
      frameId: mainFrameId,
      at: now(),
      seenAt: now(),
      page,
      finding: toFinding(causeOfFile),
    }
  }

  /** When each agent last did something here. */
  lastActs(): ReadonlyMap<string, number> {
    return this.agents
  }

  /** An agent sends input. Returns what to call once the page has had it. */
  agentInput(
    agentId: string,
    kind: InputKind,
    point?: { x: number; y: number },
  ): () => void {
    const entry: SentInput = { ...this.begin(agentId), kind, point }
    this.sent.push(entry)
    return this.track(entry)
  }

  /** An agent does something else to the page, such as run a script in it. */
  agentAct(agentId: string): () => void {
    const entry = this.begin(agentId)
    this.acts.push(entry)
    return this.track(entry)
  }

  /** An agent leaves a script that runs in every later page of this tab. */
  agentStays(agentId: string): void {
    this.staying = agentId
    this.agentAct(agentId)()
  }

  /** An agent sends a frame somewhere; without a url, back or to itself. */
  agentNavigates(
    agentId: string,
    frameId: string,
    url?: string,
    kind: NavigationKind = 'other',
  ): void {
    this.agentAct(agentId)()
    this.requests.push({
      via: 'command',
      url,
      kind,
      frameId,
      at: this.now(),
      seenAt: this.now(),
      page: this.page,
      finding: { by: 'agent', agentId, direct: true },
    })
  }

  private begin(agentId: string): Act {
    return { agentId, from: this.now(), until: Number.POSITIVE_INFINITY }
  }

  private track(entry: Act): () => void {
    this.agents.set(entry.agentId, this.now())
    this.tidy()
    return () => {
      entry.until = this.now()
      this.agents.set(entry.agentId, entry.until)
    }
  }

  /**
   * The reports of a document of the main frame begin; `used`: somebody has
   * clicked or typed in it before. If nobody has, nothing was missed.
   */
  reportsBegin(used: boolean): void {
    const { from } = this.page
    if (used) {
      this.blind.push({ from: this.now(), until: this.now() })
      return
    }
    this.blind = this.blind
      .filter((gap) => gap.from < from)
      .map((gap) => ({ ...gap, until: Math.min(gap.until, from - 1) }))
  }

  /** From now on nothing is reported, until the returned call. */
  loseSight(onPurpose = false): () => void {
    const gap = { from: this.now(), until: Number.POSITIVE_INFINITY }
    this.blind.push(gap)
    this.quiet = onPurpose
    return () => {
      gap.until = this.now()
      this.quiet = false
    }
  }

  inputSeen(report: InputReport): void {
    this.inputs.push({ ...report, seenAt: this.now() })
    this.tidy()
  }

  /** The page asks for an address. */
  requested(request: PageRequest): void {
    const seenAt = this.now()
    const via = request.via === 'page' ? 'page' : 'browser'
    const twin = this.requests.findLast(
      (known) =>
        !known.confirmed &&
        known.via !== via &&
        (known.via === 'page' || known.via === 'browser') &&
        seenAt - known.seenAt <= FOLLOW_LINK_MS &&
        sameAddress(known.url, request.url),
    )
    if (twin) {
      twin.confirmed = true
      twin.frameId ??= request.frameId
      twin.save ||= request.save
      return
    }
    this.requests.push(this.toRequest(request, via))
    this.tidy()
  }

  /** The page opens a tab or a window. Returns what that one was opened for. */
  opens(url: string): Opening {
    const request = this.toRequest({ via: 'open', url }, 'browser')
    const finding = this.findingOf(request)
    return {
      cause: toCause(finding),
      causeOfFile: toCause(this.fromPages(finding, [request.page])),
      url,
    }
  }

  private toRequest(request: PageRequest, via: 'page' | 'browser'): Request {
    const seenAt = this.now()
    return {
      ...request,
      via,
      at: request.at ?? seenAt,
      seenAt,
      page: this.page,
      after: this.inputs.findLast(
        ({ document }) =>
          request.document === undefined || document === request.document,
      ),
    }
  }

  /** A frame begins to load another address, whoever asked for it. */
  navigationStarted(
    url: string,
    frameId: string,
    kind: NavigationKind = 'other',
  ): void {
    const at = this.now()
    const navigation: Navigation = { url, frameId, at, kind, page: this.page }
    const { openedOn } = this
    // Its own start is often missed: the tab is watched only after that.
    const mayBeOpening =
      openedOn &&
      !openedOn.navigation &&
      !openedOn.used &&
      this.pages.length === 1 &&
      kind === 'other' &&
      frameId === this.mainFrameId &&
      samePlace(openedOn.url, url)
    const isLate = openedOn && at - openedOn.at > NAVIGATION_MS
    if (mayBeOpening && isLate) {
      // He may have entered the same address again.
      const { agentId } = openedOn.finding as Finding
      navigation.finding = { by: 'unclear', agentId }
    }
    navigation.order =
      mayBeOpening && !isLate
        ? openedOn
        : this.requests.findLast(
            (order) =>
              order.via === 'command' &&
              !order.navigation &&
              order.frameId === frameId &&
              at - order.seenAt <= NAVIGATION_MS &&
              (order.url === undefined
                ? order.kind === kind
                : samePlace(order.url, url)),
          )
    if (navigation.order) navigation.order.navigation = navigation
    this.navigations.push(navigation)
    this.tidy()
  }

  /** A frame shows another document now. */
  committed(frameId: string): void {
    this.tidy()
    const navigation = this.navigations.findLast(
      (known) => known.frameId === frameId,
    )
    this.navigations = this.navigations.filter(
      (known) => known.frameId !== frameId,
    )
    for (const request of this.requests) {
      if (request.save) continue
      if ((request.frameId ?? this.mainFrameId) === frameId) request.used = true
    }
    if (frameId !== this.mainFrameId) return
    this.pages.push({
      from: this.now(),
      // Without one, it began before the reports did.
      loader: navigation ?? this.page.loader,
    })
  }

  /** Whether the user has, or may have, a part in the page shown now. */
  hasHisPart(): boolean {
    return this.isHis(this.page)
  }

  /** He has opened the page shown now, and no agent has a part in it. */
  isOnlyHis(): boolean {
    return this.agentIn(this.page, this.now()) === undefined
  }

  /** Call a moment after it began, when all that led to it is known. */
  causeOfDownload(download: DownloadStart): DownloadCause {
    const { findings, pages } = this.reasonsFor(download)
    const finding = this.fromPages(agreed(findings), pages)
    if (finding.by === 'agent' && download.watched === false) {
      return { cause: toCause({ ...finding, by: 'unclear' }) }
    }
    return { cause: toCause(finding), onlyFor: finding.onlyFor }
  }

  /** What led to a download, and the pages it may have come from. */
  private reasonsFor({ url, frameId, at }: DownloadStart): {
    findings: Finding[]
    pages: TabDocument[]
  } {
    const page = this.pageAt(at)
    const open = this.requests.filter(
      (request) =>
        (request.via === 'page' || request.via === 'browser') &&
        !request.used &&
        request.seenAt <= at + LAG_MS,
    )
    const from = (requests: Request[], navigation?: Navigation) => {
      for (const request of requests) request.used = true
      if (navigation) {
        this.navigations.splice(this.navigations.indexOf(navigation), 1)
      }
      const findings = requests.map((request) => this.findingOf(request))
      const pages = [page, ...requests.map((request) => request.page)]
      if (navigation) {
        findings.push(this.findingOfNavigation(navigation, true))
        pages.push(navigation.page)
        const asked = this.requests.find(
          (request) => request.navigation === navigation,
        )
        if (asked) asked.used = true
      }
      return { findings, pages }
    }

    const navigation = this.navigations.findLast(
      (known) => known.frameId === frameId && known.at <= at + LAG_MS,
    )
    const isSame = (request: Request) => sameAddress(request.url, url)
    const saves = open.filter((request) => request.save)
    const same = saves.filter(isSame)
    if (same.length > 0) return from(same)
    if (navigation && sameAddress(navigation.url, url)) {
      return from([], navigation)
    }
    // "Save link as": the page is not told.
    const menu = this.inputs.findLast(
      (input) =>
        input.kind === 'contextmenu' &&
        input.seenAt <= at &&
        sameAddress(input.link, url),
    )
    if (menu && this.findingOfInput(menu).by === 'user') {
      return { findings: [HIS], pages: [page] }
    }
    // The browser reports the last address of a redirect, so it can be
    // anything that is still awaited.
    if (saves.length > 0 || navigation) return from(saves, navigation)
    const other = open.filter(isSame)
    if (other.length > 0) return from(other)

    const { openedOn } = this
    const isUntouched =
      page === this.pages[0] &&
      !this.lastAct(page, at) &&
      !this.inputs.some((input) => input.seenAt >= page.from)
    if (openedOn?.finding && !openedOn.navigation && isUntouched) {
      openedOn.used = true
      const direct = samePlace(openedOn.url, url)
      return { findings: [{ ...openedOn.finding, direct }], pages: [page] }
    }
    return { findings: [this.weigh(page, at)], pages: [page] }
  }

  /** The agent's only where he had no part in any of the pages. */
  private fromPages(finding: Finding, pages: TabDocument[]): Finding {
    if (finding.by !== 'agent') return finding
    return pages.some((page) => this.isHis(page))
      ? { ...finding, by: 'unclear' }
      : finding
  }

  private get page(): TabDocument {
    return this.pages.at(-1) as TabDocument
  }

  private pageAt(at: number): TabDocument {
    return this.pages.findLast(({ from }) => from <= at) ?? this.pages[0]
  }

  private endOf(page: TabDocument): number {
    const next = this.pages[this.pages.indexOf(page) + 1]
    return next?.from ?? Number.POSITIVE_INFINITY
  }

  /** The user has, or may have, opened or used the page. */
  private isHis(page: TabDocument): boolean {
    if (page.his) return true
    const until = this.endOf(page)
    return (
      this.loaderOf(page).by !== 'agent' ||
      this.blind.some((gap) => gap.from <= until && gap.until >= page.from) ||
      this.inputs.some(
        (input) =>
          input.seenAt >= page.from &&
          input.seenAt <= until &&
          this.findingOfInput(input).by !== 'agent',
      ) ||
      // Going back shows an earlier page again, as it was left.
      (this.isRevisited(page) &&
        (this.before.his ||
          this.earlier(page).some((other) => this.isHis(other))))
    )
  }

  /** The agent that had a part in the page until `at`. */
  private agentIn(page: TabDocument, at: number): string | undefined {
    const loader = this.loaderOf(page)
    const id =
      this.lastAct(page, at)?.agentId ??
      page.agentId ??
      (loader.by === 'user' ? undefined : loader.agentId) ??
      this.staying
    if (id !== undefined || !this.isRevisited(page)) return id
    return (
      this.earlier(page)
        .map((other) => this.agentIn(other, at))
        .findLast((agentId) => agentId !== undefined) ?? this.before.agentId
    )
  }

  private isRevisited({ loader }: TabDocument): boolean {
    return 'kind' in loader && loader.kind === 'history'
  }

  private earlier(page: TabDocument): TabDocument[] {
    return this.pages.slice(0, this.pages.indexOf(page))
  }

  private lastAct(page: TabDocument, at: number): Act | undefined {
    const until = this.endOf(page)
    return [...this.acts, ...this.sent]
      .filter(
        (act) => act.from <= at && act.from <= until && act.until >= page.from,
      )
      .reduce<Act | undefined>(
        (last, act) => (last && last.until >= act.until ? last : act),
        undefined,
      )
  }

  /** Who is behind something the page does by itself at `at`. */
  private weigh(page: TabDocument, at: number): Finding {
    const agentId = this.agentIn(page, at)
    if (agentId === undefined) return HIS
    if (!this.isHis(page)) return { by: 'agent', agentId }
    const act = this.lastAct(page, at)
    const his = this.inputs.findLast(
      (input) =>
        input.seenAt >= page.from &&
        input.seenAt <= at + INPUT_LAG_MS &&
        this.findingOfInput(input).by !== 'agent',
    )
    const wasLast = his && !(act && act.until >= his.at - INPUT_LAG_MS)
    if (wasLast) {
      const click = this.inputs.findLast(
        (input) =>
          isResult(input) &&
          (input.onControl || input.kind === 'contextmenu') &&
          input.seenAt >= page.from &&
          input.seenAt <= at + INPUT_LAG_MS &&
          this.findingOfInput(input).by === 'user',
      )
      const isIt =
        click &&
        at - click.at <= ANSWER_MS &&
        !(act && act.until >= click.at - INPUT_LAG_MS)
      if (isIt) return { ...HIS, agentId, onlyFor: click }
    }
    const isLikely = !wasLast && act && at - act.until <= LIKELY_MS
    return { by: 'unclear', agentId, ...(isLikely && { agentDid: 'likely' }) }
  }

  /** Who asked for it; what the page reports can come a moment later. */
  private findingOf(request: Request): Finding {
    if (request.finding) return request.finding
    const finding = this.findRequester(request)
    if (this.now() - request.seenAt > LAG_MS) request.finding = finding
    return finding
  }

  private findRequester(request: Request): Finding {
    const { direct, url, page, seenAt, after: last } = request
    const age = last
      ? request.via === 'page'
        ? request.at - last.at
        : seenAt - last.seenAt
      : Number.POSITIVE_INFINITY
    if (last && age <= FOLLOW_LINK_MS) {
      const isLink =
        (direct && request.via === 'page') ||
        (last.link !== undefined && sameAddress(last.link, url ?? ''))
      if (isLink) return { ...this.findingOfInput(last), direct: true }
    }
    const finding = last && this.findingOfInput(last)
    if (finding?.by === 'user' && age <= AT_ONCE_MS.user) {
      const agentToo = [...this.acts, ...this.sent].some(
        ({ from }) => from <= seenAt && from >= seenAt - AT_ONCE_MS.agent,
      )
      if (!agentToo) return finding
    }
    return this.weigh(page, seenAt)
  }

  private findingOfInput(input: SeenInput): Finding {
    if (isResult(input)) {
      const before = this.inputs
        .slice(0, this.inputs.indexOf(input))
        .findLast(
          (other) => !isResult(other) && other.document === input.document,
        )
      // Nothing an agent sends clicks without a pointer or a key before it.
      return before && input.at - before.at <= AT_ONCE_MS.user
        ? this.findingOfInput(before)
        : HIS
    }
    this.matchPoints()
    if (input.sent) return { by: 'agent', agentId: input.sent.agentId }
    // Without a place to go by, there must be one sent input for each seen.
    const sent = this.sent.filter((entry) => !entry.taken && fits(entry, input))
    if (sent.length === 0) return HIS
    const seen = this.inputs.filter(
      (other) => !other.sent && sent.some((entry) => fits(entry, other)),
    )
    const { agentId } = sent[0]
    return { by: seen.length <= sent.length ? 'agent' : 'unclear', agentId }
  }

  private matchPoints(): void {
    for (const input of this.inputs) {
      if (input.sent || !input.point || isResult(input)) continue
      const { point } = input
      const entry = this.sent.find(
        (candidate) =>
          !candidate.taken &&
          candidate.point &&
          fits(candidate, input) &&
          Math.abs(candidate.point.x - point.x) <= 1 &&
          Math.abs(candidate.point.y - point.y) <= 1,
      )
      if (!entry) continue
      entry.taken = true
      input.sent = entry
    }
  }

  private findingOfNavigation(navigation: Navigation, toFile = false): Finding {
    const { url, frameId, at, kind, page, order } = navigation
    if (navigation.finding) return navigation.finding
    if (order?.via === 'opening' && !toFile)
      return this.pages[0].loader as Finding
    if (order) return order.finding as Finding
    const asked = this.requests.findLast(
      (request) =>
        (request.via === 'page' || request.via === 'browser') &&
        !request.save &&
        (request.navigation ?? navigation) === navigation &&
        (request.frameId === undefined || request.frameId === frameId) &&
        at - request.seenAt <= NAVIGATION_MS &&
        request.seenAt - at <= LAG_MS &&
        sameAddress(request.url, url),
    )
    if (asked) {
      asked.navigation = navigation
      // With nobody at work in the tab any more, a link that is followed is
      // his. That is enough to call the next page his, but not a file.
      const isLink = this.quiet && asked.direct && asked.via === 'browser'
      return isLink && !toFile ? HIS : this.findingOf(asked)
    }
    if (frameId !== this.mainFrameId) return this.weigh(page, at)
    if (kind === 'history') {
      // The page can go back by itself, and so can the user.
      const finding = this.weigh(page, at)
      return finding.by === 'agent' ? { ...finding, by: 'unclear' } : finding
    }
    // Nobody asked: address bar, bookmark or reload button.
    return HIS
  }

  private loaderOf(page: TabDocument): Finding {
    const { loader } = page
    if (!('kind' in loader)) return loader
    if (loader.finding) return loader.finding
    const finding = this.findingOfNavigation(loader)
    // What the page asked for can be reported a moment late.
    if (this.now() - page.from > LAG_MS) loader.finding = finding
    return finding
  }

  /** Forgets what is too old to matter, but not who had a part in a page. */
  private tidy(): void {
    const now = this.now()
    const isOld = (at: number) => now - at > KEEP_MS
    for (const page of this.pages) this.loaderOf(page)
    for (const request of this.requests) {
      if (now - request.seenAt > LAG_MS) this.findingOf(request)
    }

    const drop = Math.max(
      this.inputs.length - KEEP_ENTRIES,
      this.inputs.findLastIndex(({ seenAt }) => isOld(seenAt)) + 1,
    )
    if (drop > 0) {
      for (const input of this.inputs.slice(0, drop)) {
        if (this.findingOfInput(input).by !== 'agent') {
          this.pageAt(input.seenAt).his = true
        }
      }
      this.inputs = this.inputs.slice(drop)
    }
    const keepActs = <T extends Act>(acts: T[]): T[] => {
      const kept = acts
        .filter(({ until }) => !isOld(until))
        .slice(-KEEP_ENTRIES)
      if (kept.length === acts.length) return acts
      const stays = new Set(kept)
      for (const act of acts) {
        if (!stays.has(act)) this.pageAt(act.from).agentId = act.agentId
      }
      return kept
    }
    this.sent = keepActs(this.sent)
    this.acts = keepActs(this.acts)
    // A file that is still awaited may come at any time.
    this.requests = this.requests
      .filter(({ seenAt, save, used }) => (save && !used) || !isOld(seenAt))
      .slice(-KEEP_ENTRIES)
    this.navigations = this.navigations.slice(-KEEP_ENTRIES)

    while (this.pages.length > 1 && isOld(this.pages[1].from)) {
      const [page] = this.pages
      this.before.his ||= this.isHis(page)
      this.before.agentId = this.agentIn(page, now) ?? this.before.agentId
      this.pages.shift()
    }
    const { from } = this.pages[0]
    this.blind = this.blind.filter(({ until }) => until >= from)
  }
}

/** Made by the browser out of a pointer or a key. */
function isResult({ kind }: InputReport): boolean {
  return kind === 'click' || kind === 'contextmenu'
}

function fits(sent: SentInput, seen: SeenInput): boolean {
  return (
    sent.kind === seen.kind &&
    seen.at >= sent.from - INPUT_LAG_MS &&
    seen.at <= sent.until + INPUT_LAG_MS
  )
}

/** The one finding of all, or that it is not clear. */
function agreed(findings: readonly Finding[]): Finding {
  const [first] = findings
  if (findings.every(({ by }) => by === first.by)) return first
  const agentId = findings.find((finding) => finding.by !== 'user')?.agentId
  return { by: 'unclear', agentId }
}

function toFinding(cause: Cause): Finding {
  return cause.by === 'agent' ? { ...cause, direct: true } : (cause as Finding)
}

function toCause({ by, agentId = '', direct, agentDid }: Finding): Cause {
  if (by === 'user') return { by }
  if (by === 'agent') return { by, agentId }
  const how = direct ? 'direct' : agentDid
  return { by, agentId, ...(how && { agentDid: how }) }
}

function sameAddress(one: string | undefined, other: string): boolean {
  if (one === undefined) return false
  return one === other || addressOf(one) === addressOf(other)
}

/** The browser may go to the secure address of the same place. */
function samePlace(one: string | undefined, other: string): boolean {
  if (!one) return false
  const bare = (url: string) => addressOf(url).replace(/^https?:/, '')
  return bare(one) === bare(other)
}

function addressOf(url: string): string {
  try {
    return new URL(url).href
  } catch {
    return url
  }
}
