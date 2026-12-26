import type { DownloadWillBeginEvent } from '@roo/cdp-protocol/domains/browser'
import { actingForNobody } from './actor'
import type { AgentCommand, CdpConnection, SessionId } from './connection'
import { type PageReport, PageReports } from './page-reports'
import type { PageManager } from './pages'
import { type Cause, type InputKind, TabJournal } from './tab-journal'

/** Overridable in tests only. */
export const causeTiming = {
  /** What led to a download can be reported a moment after it. */
  settleMs: 250,
  /** When to look again for the tab of a download that is not known yet. */
  retryMs: [200, 400],
  /** The most an agent's first action in a tab waits for the reports. */
  prepareMs: 1_000,
  /**
   * How long after an agent last did something in a tab a download there can
   * still be its own. As long as an idle claim on a tab lasts.
   */
  forgetMs: 30 * 60_000,
}

/** A new tab is announced this soon after the page asked for it. */
const OPEN_TAB_MS = 10_000

/** Something an agent did outside of tabs counts for this long. */
const ELSEWHERE_MS = 60_000

const MAX_CAUSES = 200

const OPENS_TAB =
  /^(Target\.createTarget|Browser\.(createTab|duplicateTab|createWindow))$/

interface WatchedTab {
  journal: TabJournal
  /** How to end the reports, by the session they come from. */
  sessions: Map<SessionId, () => void>
  watching?: Promise<void>
  /** Set while nothing is reported although it should be. */
  regainSight?: () => void
}

interface KnownSession {
  targetId: string
  /** Of the page around it, for a frame with a session of its own. */
  parent?: SessionId
}

interface OpenedTab {
  openerId: string
  url: string
  at: number
  cause: Cause
}

interface Target {
  targetId: string
  type: string
  url: string
  openerId?: string
}

/** What an agent's script may send without changing anything in a page. */
const ONLY_READS =
  /^(Accessibility|Audits|DOMSnapshot|IO|Log|Memory|Performance|Profiler|SystemInfo|Tracing)\.|\.(enable|disable|get|describe|query|capture|resolve|request|release|discard|collect|push|print|search|stopLoading|addBinding|removeBinding|setAutoAttach|bringToFront)/

/** What changes a page whoever sends it. */
const ACTS =
  /^(Input|WebMCP)\.|^Page\.(handleJavaScriptDialog|setDocumentContent)$|^DOM\.setFileInputFiles$/

/**
 * Finds out who caused each download the browser begins: an agent, or the
 * user. What counts is what led to this one download, not whose tab it was
 * in. From an agent's first action in a tab on, everything that happens there
 * is written down (TabJournal). In tabs no agent has touched, and in those
 * where the last time is long ago, every download is the user's.
 */
export class DownloadCauses {
  private readonly reports: PageReports
  private readonly tabs = new Map<string, WatchedTab>()
  private readonly known = new Map<SessionId, KnownSession>()
  /** The page each frame seen in a watched tab belongs to. */
  private readonly frames = new Map<string, string>()
  private readonly causes = new Map<string, Promise<Cause>>()
  private opened: OpenedTab[] = []
  /** Tabs agents are opening whose number is not known yet. */
  private opening = 0
  private elsewhere: { agentId: string; at: number } | undefined
  private epoch: number

  /** Whether an agent is at work now; what it did then stays its own. */
  isWorking: (agentId: string) => boolean = () => false

  constructor(
    private readonly connection: CdpConnection,
    private readonly pages: PageManager,
    private readonly pageOfFrame: (
      frameId: string,
    ) => Promise<{ targetId: string } | undefined>,
  ) {
    this.epoch = connection.connectionEpoch?.() ?? 0
    this.reports = new PageReports(connection, (...report) =>
      this.onReport(...report),
    )
    if (!connection.watchAgentCommands || !connection.onSessionEvent) return
    connection.watchAgentCommands((command) => this.onCommand(command))
    connection.Browser.on('downloadWillBegin', (event) => {
      this.causes.set(event.guid, this.decide(event))
      for (const oldest of this.causes.keys()) {
        if (this.causes.size <= MAX_CAUSES) break
        this.causes.delete(oldest)
      }
    })
    connection.Target.on('attachedToTarget', (raw) => {
      this.checkConnection()
      const { sessionId, targetInfo } = raw as {
        sessionId: SessionId
        targetInfo: Target
      }
      this.known.set(sessionId, { targetId: targetInfo.targetId })
    })
    connection.Target.on('detachedFromTarget', ({ sessionId }) => {
      if (sessionId) this.onDetached(sessionId)
    })
    connection.Target.on('targetCreated', ({ targetInfo }) =>
      this.onTab(targetInfo as Target),
    )
    connection.onSessionEvent('Target.attachedToTarget', (raw, parent) =>
      this.onFrameSession(
        raw as { sessionId: SessionId; targetInfo: Target },
        parent,
      ),
    )
    this.onPageEvent('Page.frameAttached', ({ frameId }, targetId) => {
      this.noteFrame(frameId, targetId)
    })
    this.onPageEvent(
      'Page.frameRequestedNavigation',
      ({ frameId, url, disposition }, targetId, { journal }) => {
        this.noteFrame(frameId, targetId)
        if (disposition === 'currentTab' || disposition === 'download') {
          journal.requested({ via: 'browser', url, frameId })
        } else {
          this.noteOpened(targetId, url, journal)
        }
      },
    )
    this.onPageEvent('Page.windowOpen', ({ url }, targetId, { journal }) => {
      this.noteOpened(targetId, url, journal)
    })
    this.onPageEvent(
      'Page.frameStartedNavigating',
      ({ frameId, url, navigationType }, targetId, { journal }) => {
        this.noteFrame(frameId, targetId)
        if (/samedocument/i.test(navigationType)) return
        const isHistory = /history|restore/i.test(navigationType)
        journal.navigationStarted(url, frameId, isHistory)
      },
    )
    this.onPageEvent('Page.frameNavigated', ({ frame }, targetId, tab) => {
      this.noteFrame(frame.id, targetId)
      tab.journal.committed(frame.id)
    })
  }

  /** Who caused the download `guid`; the user when nothing is known of it. */
  async causeOf(guid: string): Promise<Cause> {
    return (await this.causes.get(guid)) ?? USER
  }

  private async decide(event: DownloadWillBeginEvent): Promise<Cause> {
    const { url, frameId } = event
    const at = Date.now()
    this.forgetIdle()
    await Bun.sleep(causeTiming.settleMs)
    for (const wait of [0, ...causeTiming.retryMs]) {
      if (wait) await Bun.sleep(wait)
      const targetId = await this.tabOf(frameId)
      const tab = targetId === undefined ? undefined : this.tabs.get(targetId)
      if (tab) {
        const watched = frameId === targetId || this.frames.has(frameId)
        return tab.journal.causeOfDownload({ url, frameId, at, watched })
      }
      // A tab an agent opens on a file downloads it before anyone is told
      // which tab that is.
      if (targetId !== undefined && this.opening === 0) return USER
    }
    const { elsewhere } = this
    return elsewhere && at - elsewhere.at <= ELSEWHERE_MS
      ? { by: 'unclear', agentId: elsewhere.agentId }
      : USER
  }

  private async tabOf(frameId: string): Promise<string | undefined> {
    if (!frameId) return undefined
    if (this.tabs.has(frameId)) return frameId
    return (
      this.frames.get(frameId) ??
      (await this.pageOfFrame(frameId).catch(() => undefined))?.targetId
    )
  }

  private onCommand(command: AgentCommand): Promise<void> | undefined {
    const { method, actor, sessionId } = command
    if (OPENS_TAB.test(method)) {
      void this.noteCreated(command)
      return undefined
    }
    if (method === 'Target.sendMessageToTarget') {
      const { targetId, sessionId: to } = command.params() as {
        targetId?: string
        sessionId?: string
      }
      return this.act(command, targetId ?? this.known.get(to ?? '')?.targetId)
    }
    if (sessionId === undefined) return undefined
    const acts =
      ACTS.test(method) ||
      isNavigation(method) ||
      (actor.acting && !ONLY_READS.test(method))
    if (!acts || isMove(command)) return undefined
    return this.act(command, this.known.get(sessionId)?.targetId, sessionId)
  }

  /** Writes down what the agent does, once the page's reports have begun. */
  private act(
    command: AgentCommand,
    targetId: string | undefined,
    sessionId?: SessionId,
  ): Promise<void> | undefined {
    const pageId = targetId && this.pageAround(targetId, sessionId)
    const page = pageId && this.pages.getInfoByTarget(pageId)
    if (!pageId || (!page && !this.tabs.has(pageId))) {
      return this.actInUnknown(command, pageId)
    }
    const tab = this.tabs.get(pageId) ?? this.addTab(pageId, USER)
    if (tab.sessions.size > 0 && !tab.watching && !tab.regainSight) {
      this.write(command, tab, pageId)
      return undefined
    }
    return this.watched(pageId, tab).then(() =>
      this.write(command, tab, pageId),
    )
  }

  /** A target that is no known tab: a new one, a worker, an extension. */
  private actInUnknown(
    command: AgentCommand,
    targetId: string | undefined,
  ): Promise<void> | undefined {
    const note = () => {
      this.elsewhere = { agentId: command.actor.id, at: Date.now() }
    }
    if (targetId === undefined) {
      note()
      return undefined
    }
    return actingForNobody(async () => {
      await this.pages.list().catch(() => undefined)
      const page = await this.pageOfFrame(targetId).catch(() => undefined)
      const pageId = page?.targetId ?? targetId
      if (!this.pages.getInfoByTarget(pageId)) return note()
      const tab = this.tabs.get(pageId) ?? this.addTab(pageId, USER)
      await this.watched(pageId, tab)
      this.write(command, tab, pageId)
    })
  }

  private write(
    { method, actor, params, sessionId, answer }: AgentCommand,
    { journal }: WatchedTab,
    pageId: string,
  ): void {
    const ends: (() => void)[] = []
    if (isNavigation(method)) {
      const { url, frameId } = params() as { url?: string; frameId?: string }
      const own = this.known.get(sessionId ?? '')?.targetId
      journal.agentNavigates(actor.id, frameId ?? own ?? pageId, url)
    } else {
      const input = method.startsWith('Input.') ? inputOf(method, params()) : []
      for (const { kind, point } of input) {
        ends.push(journal.agentInput(actor.id, kind, point))
      }
      if (input.length === 0) ends.push(journal.agentAct(actor.id))
    }
    const done = () => {
      for (const end of ends) end()
    }
    answer.then(done, done)
  }

  private async noteCreated({ actor, answer }: AgentCommand): Promise<void> {
    this.opening++
    try {
      const { targetId, tab, window } = (await answer) as {
        targetId?: string
        tab?: { targetId?: string }
        window?: { windowId: number }
      }
      const created = targetId ?? tab?.targetId
      const targets = window
        ? (await this.pages.list())
            .filter(({ windowId }) => windowId === window.windowId)
            .map((page) => page.targetId)
        : created
          ? [created]
          : []
      for (const id of targets) {
        if (this.tabs.has(id)) continue
        const added = this.addTab(id, { by: 'agent', agentId: actor.id })
        void this.watched(id, added)
      }
    } catch {
      // No tab was opened.
    } finally {
      this.opening--
    }
  }

  /** A page opens a tab or a window; its number comes separately. */
  private noteOpened(openerId: string, url: string, journal: TabJournal): void {
    const cause = journal.requested({ via: 'open', url })
    this.opened.push({ openerId, url, at: Date.now(), cause })
  }

  private onTab({ targetId, type, url, openerId }: Target): void {
    if (type !== 'page' || this.tabs.has(targetId)) return
    const now = Date.now()
    this.opened = this.opened.filter(({ at }) => now - at <= OPEN_TAB_MS)
    const asked =
      this.opened.find(
        (entry) => entry.openerId === openerId && sameOrBlank(entry.url, url),
      ) ??
      (openerId === undefined
        ? this.opened.find((entry) => entry.url === url)
        : undefined)
    if (asked) this.opened.splice(this.opened.indexOf(asked), 1)
    const opener = openerId === undefined ? undefined : this.tabs.get(openerId)
    const cause = asked?.cause ?? opener?.journal.causeNow()
    if (!cause) return
    const tab = this.addTab(targetId, cause)
    // The user's own tab need not be watched before an agent works in it.
    if (cause.by !== 'user') void this.watched(targetId, tab)
  }

  private addTab(targetId: string, cause: Cause): WatchedTab {
    const tab = {
      journal: new TabJournal(targetId, cause),
      sessions: new Map(),
    }
    this.tabs.set(targetId, tab)
    this.frames.set(targetId, targetId)
    return tab
  }

  /** Resolves once the tab is watched, or that takes too long. */
  private async watched(targetId: string, tab: WatchedTab): Promise<void> {
    tab.watching ??= actingForNobody(() => this.watch(targetId, tab)).finally(
      () => {
        tab.watching = undefined
      },
    )
    const late = Bun.sleep(causeTiming.prepareMs).then(() => 'late')
    if ((await Promise.race([tab.watching, late])) !== 'late') return
    // It goes on in the background; until then not everything is seen.
    tab.regainSight ??= tab.journal.loseSight()
  }

  private async watch(targetId: string, tab: WatchedTab): Promise<void> {
    const find = async () =>
      (await this.pages.list()).find((info) => info.targetId === targetId)
    try {
      const page = this.pages.getInfoByTarget(targetId) ?? (await find())
      if (!page) return
      const { sessionId } = await this.pages.getSession(page.pageId)
      const frames = [...this.known]
        .filter(([, { parent }]) => parent === sessionId)
        .map(([id]) => id)
      await Promise.all(
        [sessionId, ...frames].map((id) => this.report(id, tab)),
      )
      if (!tab.sessions.has(sessionId)) throw new Error('No reports')
      tab.regainSight?.()
      tab.regainSight = undefined
    } catch {
      // Blocked by a dialog, unless it is closed. The next action tries again.
      if (await find().catch(() => undefined)) {
        tab.regainSight ??= tab.journal.loseSight()
      }
    }
  }

  private async report(sessionId: SessionId, tab: WatchedTab): Promise<void> {
    if (tab.sessions.has(sessionId)) return
    tab.sessions.set(sessionId, () => {})
    try {
      tab.sessions.set(sessionId, await this.reports.start(sessionId))
    } catch {
      tab.sessions.delete(sessionId)
    }
  }

  private onReport(
    report: PageReport,
    sessionId: SessionId,
    document: string,
  ): void {
    const tab = this.tabs.get(this.pageOfSession(sessionId) ?? '')
    if (!tab) return
    const { journal } = tab
    if (report.type === 'ready') {
      if (report.used) journal.usedBefore()
    } else if (report.type === 'navigate') {
      const { url, at, direct, save } = report
      journal.requested({ via: 'page', url, at, document, direct, save })
    } else {
      const { type: kind, at, x, y, link } = report
      const point = x === undefined || y === undefined ? undefined : { x, y }
      journal.inputSeen({ kind, at, document, point, link })
    }
  }

  private onFrameSession(
    { sessionId, targetInfo }: { sessionId: SessionId; targetInfo: Target },
    parent: SessionId,
  ): void {
    this.known.set(sessionId, { targetId: targetInfo.targetId, parent })
    if (targetInfo.type !== 'iframe') return
    const pageId = this.pageOfSession(parent)
    const tab = pageId === undefined ? undefined : this.tabs.get(pageId)
    if (pageId === undefined || !tab?.sessions.has(parent)) return
    this.noteFrame(targetInfo.targetId, pageId)
    void actingForNobody(() => this.report(sessionId, tab))
  }

  private onDetached(sessionId: SessionId): void {
    const pageId = this.pageOfSession(sessionId)
    const isPage = this.known.get(sessionId)?.parent === undefined
    this.known.delete(sessionId)
    const tab = pageId === undefined ? undefined : this.tabs.get(pageId)
    if (!tab?.sessions.delete(sessionId) || !isPage) return
    tab.regainSight ??= tab.journal.loseSight()
  }

  /** A new connection has none of the sessions of the last one. */
  private checkConnection(): void {
    const epoch = this.connection.connectionEpoch?.() ?? 0
    if (epoch === this.epoch) return
    this.epoch = epoch
    for (const [id] of this.known) this.onDetached(id)
  }

  private forgetIdle(): void {
    this.checkConnection()
    const now = Date.now()
    for (const [targetId, { journal, sessions }] of this.tabs) {
      const atWork = [...journal.lastActs()].some(
        ([agentId, at]) =>
          now - at <= causeTiming.forgetMs || this.isWorking(agentId),
      )
      if (atWork) continue
      for (const stop of sessions.values()) stop()
      this.tabs.delete(targetId)
      for (const [frameId, page] of this.frames) {
        if (page === targetId) this.frames.delete(frameId)
      }
    }
  }

  private noteFrame(frameId: string, targetId: string): void {
    this.frames.set(frameId, targetId)
  }

  private pageOfSession(sessionId: SessionId): string | undefined {
    const session = this.known.get(sessionId)
    if (!session) return undefined
    return session.parent === undefined
      ? session.targetId
      : this.pageOfSession(session.parent)
  }

  /** The page target a target is, or is a frame of. */
  private pageAround(
    targetId: string,
    sessionId: SessionId | undefined,
  ): string | undefined {
    const parent =
      sessionId === undefined ? undefined : this.known.get(sessionId)?.parent
    return (
      (parent === undefined ? undefined : this.pageOfSession(parent)) ??
      this.frames.get(targetId) ??
      targetId
    )
  }

  /** Events of watched tabs, each from the one session that is watched. */
  private onPageEvent(
    event: string,
    handler: (
      // biome-ignore lint/suspicious/noExplicitAny: each event has its own
      params: any,
      targetId: string,
      tab: WatchedTab,
    ) => void,
  ): void {
    this.connection.onSessionEvent?.(event, (params, sessionId) => {
      const targetId = this.pageOfSession(sessionId)
      const tab = targetId === undefined ? undefined : this.tabs.get(targetId)
      if (targetId !== undefined && tab?.sessions.has(sessionId)) {
        handler(params, targetId, tab)
      }
    })
  }
}

const USER: Cause = { by: 'user' }

function isNavigation(method: string): boolean {
  return /^Page\.(navigate|reload|navigateToHistoryEntry)$/.test(method)
}

/** Moving and scrolling start nothing. */
function isMove({ method, params }: AgentCommand): boolean {
  return (
    method === 'Input.dispatchMouseEvent' &&
    /^(mouseMoved|mouseWheel)$/.test(String(params().type))
  )
}

/** The real input events a command makes in the page. */
function inputOf(
  method: string,
  { type, x, y }: Record<string, unknown>,
): { kind: InputKind; point?: { x: number; y: number } }[] {
  const point =
    typeof x === 'number' && typeof y === 'number' ? { x, y } : undefined
  switch (`${method}:${type}`) {
    case 'Input.dispatchMouseEvent:mousePressed':
      return [{ kind: 'pointerdown', point }]
    case 'Input.dispatchMouseEvent:mouseReleased':
      return [{ kind: 'pointerup', point }]
    case 'Input.dispatchKeyEvent:keyDown':
    case 'Input.dispatchKeyEvent:rawKeyDown':
      return [{ kind: 'keydown' }]
    case 'Input.dispatchKeyEvent:keyUp':
      return [{ kind: 'keyup' }]
    case 'Input.dispatchTouchEvent:touchStart':
      return [{ kind: 'pointerdown' }]
    case 'Input.dispatchTouchEvent:touchEnd':
      return [{ kind: 'pointerup' }]
    case 'Input.synthesizeTapGesture:undefined':
      return [{ kind: 'pointerdown' }, { kind: 'pointerup' }]
    default:
      return []
  }
}

/** A new tab may not have its address yet when it is announced. */
function sameOrBlank(asked: string, shown: string): boolean {
  return !asked || !shown || shown === 'about:blank' || asked === shown
}
