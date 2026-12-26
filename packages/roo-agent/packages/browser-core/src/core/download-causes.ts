import type { DownloadWillBeginEvent } from '@roo/cdp-protocol/domains/browser'
import { actingForNobody } from './actor'
import type { AgentCommand, CdpConnection, SessionId } from './connection'
import { type PageReport, PageReports } from './page-reports'
import type { PageManager } from './pages'
import {
  type Cause,
  type InputKind,
  type NavigationKind,
  type Opening,
  TabJournal,
} from './tab-journal'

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
  /** How long the page script stays after the last agent there has ended. */
  reportMs: 2 * 60_000,
  /** The most a look into the page may take before it is given up. */
  lookMs: 500,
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
  /** The tab whose page opened this one. */
  openerId?: string
  /** The sessions its events come from, with how to end the page's reports. */
  sessions: Map<SessionId, () => Promise<void>>
  /** False once the page script has been taken away on purpose. */
  isReporting: boolean
  /** How often the script was taken away; one still on its way in goes too. */
  ends: number
  endTimer?: ReturnType<typeof setTimeout>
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
  opening: Opening
}

interface Target {
  targetId: string
  type: string
  url: string
  openerId?: string
}

/**
 * The commands that count as doing something in a page. Everything else only
 * looks, or changes nothing a page can notice, such as reading, pictures,
 * switching a domain on, moving the mouse and scrolling.
 */
const ACTS = commands({
  Input:
    'dispatchDragEvent dispatchKeyEvent dispatchMouseEvent dispatchTouchEvent emulateTouchFromMouseEvent imeSetComposition insertText synthesizeTapGesture',
  Page: 'navigate reload navigateToHistoryEntry handleJavaScriptDialog setDocumentContent',
  DOM: 'setFileInputFiles',
  WebMCP: 'invokeTool',
})

/**
 * These only count in the agent's own script, and in a tool that works on an
 * element (Actor.acting): Roo sends some of them to read a page.
 */
const ACTS_IN_SCRIPTS = commands({
  Runtime: 'evaluate callFunctionOn runScript',
  Debugger:
    'evaluateOnCallFrame restartFrame setBreakpoint setBreakpointByUrl setBreakpointOnFunctionCall setReturnValue setScriptSource setVariableValue',
  DOM: 'copyTo focus forceShowInterest forceShowPopover moveTo redo removeAttribute removeNode setAttributeValue setAttributesAsText setNodeName setNodeValue setOuterHTML undo',
  DOMStorage: 'clear removeDOMStorageItem setDOMStorageItem',
  Page: 'addScriptToEvaluateOnLoad addScriptToEvaluateOnNewDocument',
  Fetch:
    'continueRequest continueResponse continueWithAuth failRequest fulfillRequest',
  ServiceWorker:
    'deliverPushMessage dispatchPeriodicSyncEvent dispatchSyncEvent skipWaiting startWorker updateRegistration',
  Autofill: 'trigger',
  Passwords: 'fillCredential',
  Payments: 'fillCard',
  FedCm: 'clickDialogButton openUrl selectAccount',
  Emulation: 'setVirtualTimePolicy',
})

/** The same, but not in any one tab. */
const ACTS_ELSEWHERE = commands({
  Extensions: 'loadUnpacked setStorageItems triggerAction',
  PWA: 'install launch launchFilesInApp openCurrentPageInApp',
})

/** A script left behind for the later pages of a tab. */
const STAYS = commands({
  Debugger: 'setBreakpointByUrl',
  Page: 'addScriptToEvaluateOnLoad addScriptToEvaluateOnNewDocument',
})

/**
 * Gives a page the browser's own controls. Nobody could tell any more who a
 * download comes from, and the page could open Roo's and local pages.
 */
const HANDS_OVER_CONTROL = 'Target.exposeDevToolsProtocol'

function commands(domains: Record<string, string>): ReadonlySet<string> {
  return new Set(
    Object.entries(domains).flatMap(([domain, names]) =>
      names.split(' ').map((name) => `${domain}.${name}`),
    ),
  )
}

/**
 * Finds out who caused each download the browser begins: an agent, or the
 * user. What counts is what led to this one download, not whose tab it was
 * in. From an agent's first action in a tab on, everything that happens there
 * is written down (TabJournal). In tabs no agent has touched, and in those
 * where the last time is long ago, every download is the user's.
 *
 * The script that reports his clicks is only in a page while an agent works
 * in it and for a short time after: see endReports.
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

  /** Agents whose chat is deleted. */
  private readonly gone = new Set<string>()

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
      ({ frameId, url, disposition, reason }, targetId, { journal }) => {
        this.noteFrame(frameId, targetId)
        if (disposition === 'currentTab' || disposition === 'download') {
          const direct = /^(anchorClick|formSubmission)/.test(reason)
          journal.requested({ via: 'browser', url, frameId, direct })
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
        const kind: NavigationKind = /history|restore/i.test(navigationType)
          ? 'history'
          : /reload/i.test(navigationType)
            ? 'reload'
            : 'other'
        journal.navigationStarted(url, frameId, kind)
      },
    )
    this.onPageEvent('Page.frameNavigated', ({ frame }, targetId, tab) => {
      this.noteFrame(frame.id, targetId)
      tab.journal.committed(frame.id)
      if (frame.id === targetId) this.leaveHisPage(targetId, tab)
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
      if (tab && targetId !== undefined) {
        return await this.causeIn(targetId, tab, { url, frameId, at })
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

  private async causeIn(
    targetId: string,
    tab: WatchedTab,
    download: { url: string; frameId: string; at: number },
  ): Promise<Cause> {
    const { journal } = tab
    const { frameId } = download
    if (!tab.isReporting) await this.lookOnce(targetId, tab)
    const watched = frameId === targetId || this.frames.has(frameId)
    const { cause, onlyFor } = journal.causeOfDownload({ ...download, watched })
    if (onlyFor?.kind === 'click') {
      const reached = await inTime(
        this.reports.didClickReachAnything(onlyFor.document),
      )
      const agentId = [...journal.lastActs().keys()].at(-1)
      if (!reached && agentId) return { by: 'unclear', agentId }
    }
    if (cause.by === 'agent' && this.isHisPopupOpen(targetId)) {
      return { ...cause, by: 'unclear' }
    }
    return cause
  }

  /**
   * Nobody can be asked any more once the chat is deleted, and the page
   * script is gone as well. The browser itself still knows whether anybody
   * has ever clicked or typed in the page; if not, he had no part in it.
   */
  private async lookOnce(targetId: string, { journal, sessions }: WatchedTab) {
    const agents = [...journal.lastActs().keys()]
    if (!agents.every((id) => this.gone.has(id))) return
    const [sessionId] = sessions.keys()
    if (sessionId === undefined) return
    const used = await inTime(
      actingForNobody(() => this.reports.wasUsed(sessionId, targetId)),
    )
    journal.reportsBegin(used !== false)
  }

  /** A window the page has opened can start downloads in the page. */
  private isHisPopupOpen(targetId: string): boolean {
    return [...this.tabs.values()].some(
      ({ openerId, journal }) => openerId === targetId && journal.hasHisPart(),
    )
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
    if (handsOverControl(method, command.params)) {
      throw new Error(`${HANDS_OVER_CONTROL} is not available to agents.`)
    }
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
    if (ACTS_ELSEWHERE.has(method)) return this.actInUnknown(command, undefined)
    if (sessionId === undefined) return undefined
    const acts =
      ACTS.has(method) || (actor.acting && ACTS_IN_SCRIPTS.has(method))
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
    const tab = this.tabs.get(pageId) ?? this.addTab(pageId, { cause: USER })
    this.endReportsLater(pageId, tab)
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
      const tab = this.tabs.get(pageId) ?? this.addTab(pageId, { cause: USER })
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
      const kind = {
        'Page.reload': 'reload' as const,
        'Page.navigateToHistoryEntry': 'history' as const,
      }[method]
      journal.agentNavigates(actor.id, frameId ?? own ?? pageId, url, kind)
    } else if (STAYS.has(method)) {
      journal.agentStays(actor.id)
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

  private async noteCreated({
    actor,
    answer,
    params,
  }: AgentCommand): Promise<void> {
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
        const { url } = params() as { url?: string }
        const cause: Cause = { by: 'agent', agentId: actor.id }
        const added = this.addTab(id, { cause, url })
        this.endReportsLater(id, added)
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
    this.opened.push({
      openerId,
      url,
      at: Date.now(),
      opening: journal.opens(url),
    })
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
    const opening = asked?.opening ?? opener?.journal.opens(url)
    if (!opening) return
    const tab = this.addTab(targetId, opening)
    tab.openerId = asked?.openerId ?? openerId
    // The user's own tab need not be watched before an agent works in it.
    if (opening.cause.by === 'user') return
    this.endReportsLater(targetId, tab)
    void this.watched(targetId, tab)
  }

  private addTab(targetId: string, opening: Opening): WatchedTab {
    const tab: WatchedTab = {
      journal: new TabJournal(targetId, opening),
      sessions: new Map(),
      isReporting: true,
      ends: 0,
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
    const { ends } = tab
    try {
      const page = this.pages.getInfoByTarget(targetId) ?? (await find())
      if (!page) return
      const { sessionId } = await this.pages.getSession(page.pageId)
      const frames = [...this.known]
        .filter(([, { parent }]) => parent === sessionId)
        .map(([id]) => id)
      await Promise.all(
        [sessionId, ...frames].map((id) => this.report(id, tab, ends)),
      )
      if (!tab.sessions.has(sessionId)) throw new Error('No reports')
      if (tab.ends !== ends) return
      tab.isReporting = true
      tab.regainSight?.()
      tab.regainSight = undefined
    } catch {
      // Blocked by a dialog, unless it is closed. The next action tries again.
      if (await find().catch(() => undefined)) {
        tab.regainSight ??= tab.journal.loseSight()
      }
    }
  }

  private async report(
    sessionId: SessionId,
    tab: WatchedTab,
    ends = tab.ends,
  ): Promise<void> {
    if (tab.isReporting && tab.sessions.has(sessionId)) return
    tab.sessions.set(sessionId, NOTHING_TO_END)
    if (tab.ends !== ends) return
    try {
      const end = await this.reports.start(sessionId)
      if (tab.ends === ends) tab.sessions.set(sessionId, end)
      else await end()
    } catch {
      tab.sessions.delete(sessionId)
      // A frame that is still there, and nobody knows what he does in it.
      if (this.known.get(sessionId)?.parent !== undefined) {
        tab.journal.reportsBegin(true)
      }
    }
  }

  /**
   * An agent's run is over, or its chat deleted (`isGone`): then the script
   * leaves its pages at once.
   */
  async agentEnded(agentId: string, isGone = false): Promise<void> {
    if (isGone) this.gone.add(agentId)
    const ends: Promise<void>[] = []
    for (const [targetId, tab] of this.tabs) {
      const agents = [...tab.journal.lastActs().keys()]
      if (!agents.includes(agentId)) continue
      if (isGone && !agents.some((id) => this.isWorking(id))) {
        ends.push(this.endReports(tab))
      } else {
        this.endReportsLater(targetId, tab)
      }
    }
    await Promise.all(ends)
  }

  /** Roo's server stops: nothing of it stays in any page. */
  async stop(): Promise<void> {
    const ends = [...this.tabs.values()].map((tab) => this.endReports(tab))
    await inTime(Promise.all(ends))
  }

  private endReportsLater(targetId: string, tab: WatchedTab): void {
    clearTimeout(tab.endTimer)
    tab.endTimer = setTimeout(() => {
      if (this.tabs.get(targetId) !== tab) return
      const agents = [...tab.journal.lastActs().keys()]
      // Still at work: the end of its run sets the next timer.
      if (agents.some((id) => this.isWorking(id))) return
      void this.endReports(tab)
    }, causeTiming.reportMs)
    tab.endTimer.unref?.()
  }

  /** He has opened another page himself, where no agent has done anything. */
  private leaveHisPage(targetId: string, tab: WatchedTab): void {
    setTimeout(() => {
      if (this.tabs.get(targetId) === tab && tab.journal.isOnlyHis()) {
        void this.endReports(tab)
      }
    }, causeTiming.settleMs)
  }

  /**
   * Takes the script and its listeners out of the page and all its frames.
   * What agents did there stays known, but from now on he may have done
   * something too.
   */
  private async endReports(tab: WatchedTab): Promise<void> {
    clearTimeout(tab.endTimer)
    tab.ends++
    if (tab.watching) await inTime(tab.watching)
    if (!tab.isReporting) return
    tab.isReporting = false
    tab.regainSight ??= tab.journal.loseSight(true)
    // Events of the browser itself go on; they hold no clicks.
    const ends = [...tab.sessions.values()]
    for (const id of tab.sessions.keys()) tab.sessions.set(id, NOTHING_TO_END)
    await actingForNobody(() => Promise.all(ends.map((end) => end())))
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
      if (report.main || report.used) journal.reportsBegin(report.used)
    } else if (report.type === 'navigate') {
      const { url, at, direct, save } = report
      journal.requested({ via: 'page', url, at, document, direct, save })
    } else {
      const { type: kind, at, x, y, link, onControl } = report
      const point = x === undefined || y === undefined ? undefined : { x, y }
      journal.inputSeen({ kind, at, document, point, link, onControl })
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
    if (!tab.isReporting && !tab.watching) {
      tab.sessions.set(sessionId, NOTHING_TO_END)
    } else void actingForNobody(() => this.report(sessionId, tab))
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
    for (const [targetId, tab] of this.tabs) {
      const { journal, sessions, endTimer } = tab
      const atWork = [...journal.lastActs()].some(
        ([agentId, at]) =>
          now - at <= causeTiming.forgetMs || this.isWorking(agentId),
      )
      if (atWork) continue
      clearTimeout(endTimer)
      tab.ends++
      for (const end of sessions.values()) void end()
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

const NOTHING_TO_END = async () => {}

/** Undefined when it takes too long or fails, as in a page that is busy. */
async function inTime<T>(work: Promise<T>): Promise<T | undefined> {
  const late = Bun.sleep(causeTiming.lookMs).then(() => undefined)
  return await Promise.race([work.catch(() => undefined), late])
}

/**
 * Also inside a message to a target, which can hold a further message. The
 * name counts as the browser reads it: escaped letters are the same letters.
 */
function handsOverControl(
  method: unknown,
  params: () => Record<string, unknown> | undefined,
): boolean {
  if (method === HANDS_OVER_CONTROL) return true
  if (method !== 'Target.sendMessageToTarget') return false
  const message = params()?.message
  if (typeof message !== 'string') return false
  let inner: { method?: unknown; params?: Record<string, unknown> } | null
  try {
    inner = JSON.parse(message)
  } catch {
    // The browser may read what this cannot: go by the text alone.
    return /exposeDevToolsProtocol|\\u/i.test(message)
  }
  return handsOverControl(inner?.method, () => inner?.params)
}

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
