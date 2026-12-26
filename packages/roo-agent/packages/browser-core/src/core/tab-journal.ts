/**
 * What agents and the user have done in one tab, and from that who caused a
 * download in it.
 *
 *   input an agent sent  ─┐
 *   input the page saw   ─┼─> who caused this request ─> who caused this
 *   scripts agents sent  ─┘   (link, script, form...)     download
 *
 * The page reports every real click and key (page-reports.ts). One that
 * matches no input an agent has sent is the user's. Whatever a page asks for
 * right after an input is because of that input. Where nothing says it that
 * clearly, both have a say who were at work in the document lately, and if
 * those are an agent and the user, the answer is that it is not clear.
 *
 * Times are epoch milliseconds. This class only keeps the books: it sends
 * nothing and has no timers.
 */

export type Cause =
  | { by: 'user' }
  | { by: 'agent'; agentId: string }
  /** The user or this agent. */
  | { by: 'unclear'; agentId: string }

export type InputKind = 'pointerdown' | 'pointerup' | 'keydown' | 'keyup'

/** A real input event, as the page saw it. */
export interface InputReport {
  kind: InputKind | 'click'
  /** By the page's clock, which is this computer's too. */
  at: number
  /** Tells the documents in a tab apart. */
  document: string
  /** Where in the tab, for a pointer in the main frame. */
  point?: { x: number; y: number }
  /** The address of the link that was clicked. */
  link?: string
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
  /** The browser says that a real click or key on this very link did it. */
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

/**
 * What a page asks for this soon after an input or a script is because of
 * it. For agents it is shorter, so that a slow download of the user that
 * happens to begin just then is not taken for the agent's.
 */
const AT_ONCE_MS = { user: 100, agent: 25 }

/** The browser follows a clicked link in this time, even when it is busy. */
const FOLLOW_LINK_MS = 1_000

/** A page may prepare a file, or let the user wait, for about this long. */
const RECENT_MS = 60_000

/** Clocks and events of different processes are this far apart at most. */
const LAG_MS = 150
const INPUT_LAG_MS = 50

/** A navigation begins this soon after it was asked for. */
const NAVIGATION_MS = 3_000

const KEEP_MS = 10 * 60_000
const KEEP_ENTRIES = 300

/** Long ago, or at a time nobody knows. */
const ONCE = Number.NEGATIVE_INFINITY

interface SentInput {
  kind: InputKind
  agentId: string
  from: number
  until: number
  point?: { x: number; y: number }
  taken?: boolean
}

interface SeenInput extends InputReport {
  seenAt: number
  sent?: SentInput
}

interface Act {
  agentId: string
  from: number
  until: number
}

interface Request {
  via: 'page' | 'browser' | 'command'
  /** Absent for a reload, or going back or forward. */
  url?: string
  frameId?: string
  at: number
  cause: Cause
  save?: boolean
  /** The browser and the page both report most requests. */
  confirmed?: boolean
  used?: boolean
}

interface Navigation {
  url: string
  frameId: string
  at: number
  /** Back or forward. */
  history: boolean
}

interface TabDocument {
  from: number
  loader: Cause | Navigation
  loadedAt: number
}

export class TabJournal {
  private sent: SentInput[] = []
  private inputs: SeenInput[] = []
  private acts: Act[] = []
  private requests: Request[] = []
  private navigations: Navigation[] = []
  private documents: TabDocument[]
  private blind: { from: number; until: number }[] = []
  private readonly agents = new Map<string, number>()

  constructor(
    private readonly mainFrameId: string,
    /** Who opened the tab, or who it belonged to when the journal began. */
    loader: Cause,
    private readonly now: () => number = Date.now,
  ) {
    this.documents = [
      {
        from: ONCE,
        loader,
        loadedAt: loader.by === 'user' ? ONCE : now(),
      },
    ]
    if (loader.by !== 'user') this.agents.set(loader.agentId, now())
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
    const entry: SentInput = {
      kind,
      agentId,
      from: this.now(),
      until: Number.POSITIVE_INFINITY,
      point,
    }
    this.sent.push(entry)
    return this.track(entry)
  }

  /** An agent does something else to the page, such as run a script in it. */
  agentAct(agentId: string): () => void {
    const entry: Act = {
      agentId,
      from: this.now(),
      until: Number.POSITIVE_INFINITY,
    }
    this.acts.push(entry)
    return this.track(entry)
  }

  /** An agent sends a frame somewhere; without a url, back or to itself. */
  agentNavigates(agentId: string, frameId: string, url?: string): void {
    this.agents.set(agentId, this.now())
    this.requests.push({
      via: 'command',
      url,
      frameId,
      at: this.now(),
      cause: { by: 'agent', agentId },
    })
  }

  private track(entry: Act): () => void {
    this.agents.set(entry.agentId, this.now())
    this.tidy()
    return () => {
      entry.until = this.now()
      this.agents.set(entry.agentId, entry.until)
    }
  }

  /** Somebody was at work in the document before anything was reported. */
  usedBefore(): void {
    const at = this.now()
    this.blind.push({ from: at, until: at })
  }

  /** From now on nothing is reported, until the returned call. */
  loseSight(): () => void {
    const gap = { from: this.now(), until: Number.POSITIVE_INFINITY }
    this.blind.push(gap)
    return () => {
      gap.until = this.now()
    }
  }

  inputSeen(report: InputReport): void {
    this.inputs.push({ ...report, seenAt: this.now() })
    this.tidy()
  }

  /** The page asks for an address. Returns who made it do so. */
  requested(request: PageRequest): Cause {
    const seenAt = this.now()
    if (request.via === 'open') return this.causeOfRequest(request, seenAt)
    const twin = this.requests.findLast(
      (known) =>
        !known.confirmed &&
        known.via !== request.via &&
        known.via !== 'command' &&
        seenAt - known.at <= FOLLOW_LINK_MS &&
        sameAddress(known.url, request.url),
    )
    if (twin) {
      twin.confirmed = true
      twin.frameId ??= request.frameId
      twin.save ||= request.save
      return twin.cause
    }
    const cause = this.causeOfRequest(request, seenAt)
    this.requests.push({
      via: request.via,
      url: request.url,
      frameId: request.frameId,
      at: request.at ?? seenAt,
      cause,
      save: request.save,
    })
    this.tidy()
    return cause
  }

  /** A frame begins to load another address, whoever asked for it. */
  navigationStarted(url: string, frameId: string, history = false): void {
    this.navigations.push({ url, frameId, at: this.now(), history })
    this.tidy()
  }

  /** A frame shows another document now. */
  committed(frameId: string): void {
    const at = this.now()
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
    const last = this.documents.at(-1) as TabDocument
    this.documents.push({
      from: at,
      // Without one, it began before the reports did.
      loader: navigation ?? last.loader,
      loadedAt: at,
    })
  }

  /** Call a moment after it began, when all that led to it is known. */
  causeOfDownload(download: DownloadStart): Cause {
    const { url, frameId, at, watched = true } = download
    const isOpen = (request: Request) =>
      !request.used && request.at <= at + LAG_MS
    const same = this.requests.filter(
      (request) => isOpen(request) && sameAddress(request.url, url),
    )
    if (same.length > 0) {
      same[0].used = true
      return agreed(same.map(({ cause }) => cause))
    }
    // The browser reports the last address of a redirect, so what is left is
    // to look at what the frame was waiting for.
    const waiting = this.requests.filter(
      (request) => isOpen(request) && request.save,
    )
    const causes = waiting.map(({ cause }) => cause)
    const navigation = this.navigations.findLast(
      (known) => known.frameId === frameId && known.at <= at + LAG_MS,
    )
    if (navigation) causes.push(this.causeOfNavigation(navigation))
    if (causes.length > 0) {
      for (const request of waiting) request.used = true
      return agreed(causes)
    }
    const cause = this.weigh(at)
    return cause.by === 'agent' && !watched
      ? { by: 'unclear', agentId: cause.agentId }
      : cause
  }

  /** Who most likely did something in the tab just now. */
  causeNow(): Cause {
    return this.weigh(this.now())
  }

  private causeOfRequest(request: PageRequest, seenAt: number): Cause {
    const { document, direct, url } = request
    const last = this.inputs.findLast(
      (input) => document === undefined || input.document === document,
    )
    const at = request.at ?? seenAt
    const age = last
      ? request.at === undefined
        ? seenAt - last.seenAt
        : at - last.at
      : Number.POSITIVE_INFINITY
    if (last && age <= FOLLOW_LINK_MS) {
      if (direct || (last.link !== undefined && sameAddress(last.link, url))) {
        return this.causeOfInput(last)
      }
    }
    const act = this.acts.findLast(
      ({ from }) => at >= from && at - from <= AT_ONCE_MS.agent,
    )
    const cause = last && this.causeOfInput(last)
    if (cause?.by === 'agent' && age <= AT_ONCE_MS.agent) return cause
    if (cause && cause.by !== 'agent' && age <= AT_ONCE_MS.user) {
      return act ? { by: 'unclear', agentId: act.agentId } : cause
    }
    return this.weigh(at)
  }

  private causeOfInput(input: SeenInput): Cause {
    if (input.kind === 'click') {
      const before = this.inputs
        .slice(0, this.inputs.indexOf(input))
        .findLast(
          ({ kind, document }) =>
            kind !== 'click' && document === input.document,
        )
      // Nothing an agent sends clicks without a pointer or a key before it.
      return before && input.at - before.at <= AT_ONCE_MS.user
        ? this.causeOfInput(before)
        : { by: 'user' }
    }
    this.matchPoints()
    if (input.sent) return { by: 'agent', agentId: input.sent.agentId }
    // Without a place to go by, there must be one sent input for each seen.
    const sent = this.sent.filter((entry) => !entry.taken && fits(entry, input))
    if (sent.length === 0) return { by: 'user' }
    const seen = this.inputs.filter(
      (other) => !other.sent && sent.some((entry) => fits(entry, other)),
    )
    const { agentId } = sent[0]
    return { by: seen.length <= sent.length ? 'agent' : 'unclear', agentId }
  }

  private matchPoints(): void {
    for (const input of this.inputs) {
      if (input.sent || !input.point) continue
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

  private causeOfNavigation(navigation: Navigation): Cause {
    const { url, frameId, at, history } = navigation
    const asked = this.requests.findLast(
      (request) =>
        (request.frameId === undefined || request.frameId === frameId) &&
        at - request.at <= NAVIGATION_MS &&
        request.at - at <= LAG_MS &&
        (request.url === undefined || sameAddress(request.url, url)),
    )
    if (asked) return asked.cause
    // The page can go back by itself, and so can the user.
    if (history || frameId !== this.mainFrameId) return this.weigh(at)
    // Nobody asked: address bar, bookmark or reload button.
    return { by: 'user' }
  }

  /**
   * Who was at work in the document that was open at `at`: only one of them
   * lately, or only one of them at all, and it is that one. It is never surely
   * the agent where the user has clicked or typed in the last minutes: a file
   * of the agent may be deleted, and one of the user must not.
   */
  private weigh(at: number): Cause {
    const index = this.documents.findLastIndex(({ from }) => from <= at)
    const shown = this.documents[Math.max(0, index)]
    let user: number | undefined
    let agent: { at: number; id: string } | undefined
    const note = (cause: Cause, time: number) => {
      if (cause.by !== 'agent') user = Math.max(user ?? time, time)
      if (cause.by !== 'user' && !(agent && agent.at > time)) {
        agent = { at: time, id: cause.agentId }
      }
    }
    note(this.loaderOf(shown), shown.loadedAt)
    for (const act of [...this.acts, ...this.sent]) {
      if (act.from > at || act.until < shown.from) continue
      note({ by: 'agent', agentId: act.agentId }, Math.min(act.until, at))
    }
    const input = this.inputs.findLast(
      (seen) =>
        seen.at <= at &&
        seen.seenAt >= shown.from &&
        this.causeOfInput(seen).by !== 'agent',
    )
    if (input) note(this.causeOfInput(input), input.at)
    if (!agent) return { by: 'user' }

    const agentId = agent.id
    const isLate = (time: number) => at - time <= RECENT_MS
    const gaps = this.blind.filter(
      ({ from, until }) => from <= at && until >= shown.from,
    )
    if (gaps.some(({ until }) => isLate(until)))
      return { by: 'unclear', agentId }
    if (user === undefined && gaps.length === 0) return { by: 'agent', agentId }
    const userLately = user !== undefined && isLate(user)
    const mayBeUsers = input !== undefined && at - input.at <= KEEP_MS
    if (mayBeUsers && !userLately) return { by: 'unclear', agentId }
    if (userLately === isLate(agent.at)) return { by: 'unclear', agentId }
    return userLately ? { by: 'user' } : { by: 'agent', agentId }
  }

  private loaderOf(shown: TabDocument): Cause {
    if ('by' in shown.loader) return shown.loader
    const cause = this.causeOfNavigation(shown.loader)
    // What the page asked for can be reported a moment late.
    if (this.now() - shown.from > LAG_MS) shown.loader = cause
    return cause
  }

  /** Forgets what is too old to matter, but not who was at work. */
  private tidy(): void {
    const now = this.now()
    const current = this.documents.at(-1) as TabDocument
    if (now - current.from > LAG_MS) {
      this.loaderOf(current)
      this.documents = this.documents.filter(
        (shown) => shown === current || now - shown.from < KEEP_MS,
      )
    }
    const isOld = (at: number) => now - at > KEEP_MS
    const excess = Math.max(
      this.inputs.length - KEEP_ENTRIES,
      this.inputs.findLastIndex(({ seenAt }) => isOld(seenAt)) + 1,
    )
    if (excess > 0) {
      const last = this.inputs
        .slice(0, excess)
        .findLast((input) => this.causeOfInput(input).by !== 'agent')
      this.inputs = this.inputs.slice(excess)
      if (last && last.seenAt >= current.from) {
        this.blind.push({ from: last.seenAt, until: last.seenAt })
      }
    }
    const keep = <T>(entries: T[], endOf: (entry: T) => number): T[] =>
      entries.filter((entry) => !isOld(endOf(entry))).slice(-KEEP_ENTRIES)
    this.sent = keep(this.sent, ({ until }) => until)
    const acts = keep(this.acts, ({ until }) => until)
    // The last one stays: it says that an agent was at work here at all.
    this.acts = acts.length > 0 ? acts : this.acts.slice(-1)
    this.requests = keep(this.requests, ({ at }) => at)
    this.navigations = keep(this.navigations, ({ at }) => at)
    this.blind = this.blind
      .filter(({ until }) => until >= current.from)
      .slice(-KEEP_ENTRIES)
  }
}

function fits(sent: SentInput, seen: SeenInput): boolean {
  return (
    sent.kind === seen.kind &&
    seen.at >= sent.from - INPUT_LAG_MS &&
    seen.at <= sent.until + INPUT_LAG_MS
  )
}

/** The one cause of all, or that it is not clear. */
function agreed(causes: readonly Cause[]): Cause {
  const [first] = causes
  if (causes.every((cause) => cause.by === first.by)) return first
  for (const cause of causes) {
    if (cause.by !== 'user') return { by: 'unclear', agentId: cause.agentId }
  }
  return first
}

function sameAddress(one: string | undefined, other: string): boolean {
  if (one === undefined) return false
  return one === other || addressOf(one) === addressOf(other)
}

function addressOf(url: string): string {
  try {
    return new URL(url).href
  } catch {
    return url
  }
}
