import type { BrowserSession } from '@roo/browser-core/core/session'
import { tabOwnershipOf } from '@roo/browser-core/core/tab-ownership'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { downloadsOf } from './downloads-tracker'
import {
  type FileReceiver,
  type FileTaker,
  fileReceiver,
  takerAt,
} from './file-receiver'
import { framedAddresses, framedInSession, isWebPage } from './framed-addresses'
import type { ToolContext, ToolDefinition } from './framework'
import { noteOutputSource } from './output-file'
import { followParts, shownFiles } from './page-parts'
import { pageUiOf } from './page-ui-notes'
import { drivesPage } from './tab-guard'

/**
 * Asking the user before a call opens or reads Roo's own pages or a local
 * file. The server decides which addresses need a yes and asks (PageGate,
 * apps/server/src/lib/page-access); this module makes sure no browser tool
 * gets past it:
 *
 *   1. begin():  the address and the page a call names are checked before the
 *      tool runs;
 *   2. session:  the BrowserSession the tool gets checks every address it
 *      opens and every page it reads, so playbooks and multi-page tools are
 *      covered too;
 *   3. watch:    while a call works on a page that is no website, a link,
 *      script or redirect that leads to a file is held until the user answers,
 *      and so is every file the page wants to show;
 *   4. settle(): a page (or popup) that still ended up on such an address is
 *      put back, and the call's output withheld, unless the user says yes.
 *
 * A page is judged by what it shows and by where it is going: a tab sent to a
 * slow site keeps showing the old page, and pictures of it, until the site
 * answers. What it shows includes its frames (framed-addresses.ts). Only websites
 * go without that check, because the browser itself keeps files and Roo's own
 * pages out of them; an empty page a file opened may well frame another file.
 * The same goes for the pictures and other files it shows (page-parts.ts).
 * Those that were not held, because the page was there before the call or
 * loaded them between two calls, are asked about before it is read.
 *
 * What a call saves is marked with the files and own pages it read, so that a
 * picture or copy of a file is treated like the file (output-file.ts).
 *
 * The browser's settings and extensions pages (chrome://...) may be opened and
 * read freely, but a call that clicks, types or runs a script in one asks.
 *
 * A file handed to a page (upload, drop, file_chooser) can be read by that
 * website, so the user is asked about it as well, with the site's name.
 *
 * `run` is different: its code runs inside Roo's server, where nothing can
 * keep it from files, programs and keys. So the user is asked before the first
 * script of a task. The checks above still hold for it: a yes to scripts is no
 * yes to a page they refused.
 *
 * Callers without a gate (Full access, external MCP clients, in-process
 * helpers) skip all of it.
 */
export interface PageGate {
  /** Whether doing this with the page at `url` can need the user's yes. */
  guards(url: string, purpose?: PagePurpose): boolean
  /**
   * Resolves once `url` may be opened (or changed), asking the user if needed;
   * the result is the note they added to their yes. Throws PageGateRefusal
   * otherwise.
   */
  admit(
    url: string,
    options?: PageGateAdmitOptions,
  ): Promise<string | undefined>
  /**
   * Asks about the files a local page shows, once for all of them. Never
   * throws PageGateRefusal: the page can do without those in `refused`.
   */
  admitShown(
    urls: readonly string[],
    options: PageGateShownOptions,
  ): Promise<{ refused: string[]; why?: string; note?: string }>
  /**
   * The same for handing files on this computer to a document in a tab.
   * Answers with what may be sent: the real paths of what was allowed. A link
   * could lead to another file by now, so it must not be sent itself.
   */
  admitFiles(
    files: readonly string[],
    options: PageGateFilesOptions,
  ): Promise<{ files: string[]; note?: string }>
  /** The same for running the agent's own code inside Roo's server. */
  admitCode(options?: PageGateWaitOptions): Promise<string | undefined>
}

/** Opening and reading a page, or also clicking, typing or scripting in it. */
export type PagePurpose = 'open' | 'change'

export interface PageGateWaitOptions {
  signal?: AbortSignal
  /** Stop waiting for the answer after this long (the question stays open). */
  budgetMs?: number
}

export interface PageGateAdmitOptions extends PageGateWaitOptions {
  /** Defaults to 'open'. */
  purpose?: PagePurpose
  /** The page that shows `url` in a frame. */
  embeddedIn?: string
}

export interface PageGateShownOptions extends PageGateWaitOptions {
  /** The page that shows them, and the pages in its frames. */
  pages: readonly string[]
}

export interface PageGateFilesOptions extends PageGateWaitOptions {
  /** Who gets them; not always the page in the address bar. */
  receiver: FileReceiver
  /** What the caller has downloaded and may keep, and since when. */
  downloaded?: readonly { path: string; startedAt: number }[]
}

/** The user said no, or has not answered. The message is for the model. */
export class PageGateRefusal extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PageGateRefusal'
  }
}

/** Tools that manage tabs and windows without looking inside a page. */
const NEVER_READS: ReadonlySet<string> = new Set([
  'tabs',
  'tab_groups',
  'windows',
  'downloads',
  'ask_user',
  'ask_user_wait',
])

/** Tools whose `url` is data or a file with its own read rules. */
const URL_IS_NOT_OPENED: ReadonlySet<string> = new Set(['drop', 'audio'])

/** Tools that hand the local files they name to a page. */
const SENDS_FILES: ReadonlySet<string> = new Set([
  'upload',
  'drop',
  'file_chooser',
])

/** Tools whose code runs inside Roo's server. */
const RUNS_CODE: ReadonlySet<string> = new Set(['run'])

/** `act` kinds and `computer` actions that only look around in a page. */
const LOOKS_AROUND: ReadonlySet<unknown> = new Set([
  'hover',
  'hover_at',
  'scroll',
  'screenshot',
  'zoom',
  'mouse_move',
  'wait',
  'cursor_position',
])

/** The same for a script's `browser.input(page)`. */
const INPUT_LOOKS_AROUND: ReadonlySet<string> = new Set([
  'focusedNode',
  'hover',
  'hoverAt',
  'hoverBackendNode',
  'readField',
  'readFocusedField',
  'scroll',
  'scrollLegacy',
])

/** Raw commands that change nothing in a page. */
const RAW_READS =
  /^(?:Accessibility\.|DOMSnapshot\.|Target\.|\w+\.(?:enable|disable|get|describe|capture|print|query))/

/** An address that runs a script in the page that is showing. */
const SCRIPT_ADDRESS = /^[\s\p{Cc}]*javascript:/iu

/** What the browser shows when it cannot make sense of an address. */
const NEW_TAB_PAGE = /^(?:chrome|about):[\\/]*(?:newtab|new-tab-page)\b/i

/** Raw commands that leave, close or only describe a target. */
const HOUSEKEEPING: ReadonlySet<string> = new Set([
  'Page.close',
  'Page.getNavigationHistory',
  'Page.navigate',
  'Page.navigateToHistoryEntry',
  'Target.activateTarget',
  'Target.closeTarget',
  'Target.detachFromTarget',
  'Target.getTargetInfo',
])

/** Raw commands that open an address in a page. */
const RAW_NAVIGATIONS: ReadonlySet<string> = new Set([
  'Page.navigate',
  'Page.navigateToHistoryEntry',
])

/** A click can return shortly before the navigation it caused starts. */
const LATE_NAVIGATION_MS = 300

/** A page asks for its pictures one by one; the user is asked once. */
const ASKED_TOGETHER_MS = 100

/** How long a page may take to say which frames it shows. */
const FRAMES_ANSWER_MS = 3_000

interface PausedRequest {
  requestId: string
  request: { url: string }
  /** The frame that loads it; a tab's main frame has the target's id. */
  frameId?: string
  resourceType?: string
}

interface WatchConnection extends ProtocolApi {
  session(sessionId: string): ProtocolApi
  onSessionEvent(
    event: string,
    handler: (params: unknown, sessionId: string) => void,
  ): () => void
}

type Params = Record<string, unknown>
type AnyFunction = (...args: unknown[]) => unknown

export class GatedCall {
  /** The session the tool must use; see the module comment. */
  readonly session: BrowserSession
  /** What the user wrote next to a yes, for the call's result. */
  readonly notes: string[] = []
  /** What the caller should know about where its pages ended up. */
  readonly remarks: string[] = []
  private readonly startedAt = Date.now()
  private readonly readsPages: boolean
  /** What this call does with the pages it works on. */
  private readonly purpose: PagePurpose
  private readonly popupCursor: number | undefined
  /**
   * Pages this call read, opened or navigated, with the addresses each had
   * before; settle() looks at where they are now.
   */
  private readonly touched = new Map<number, readonly string[]>()
  /** Addresses those pages have shown since, however briefly. */
  private readonly shown = new Map<number, Set<string>>()
  /** Pages this call worked on, so that what they frame matters. */
  private readonly read = new Set<number>()
  /** Pages this call opened at an address other than the new tab page. */
  private readonly opened = new Set<number>()
  private readonly unsubscribe: (() => void)[] = []
  private readonly watched = new Map<number, Promise<() => Promise<void>>>()
  private readonly decisions = new Set<Promise<void>>()
  /** Files pages want to show, until the next question; by page. */
  private readonly wanted = new Map<number, PausedRequest[]>()
  private refusal: string | undefined

  constructor(
    private readonly gate: PageGate,
    private readonly def: Pick<ToolDefinition, 'name' | 'annotations'>,
    private readonly args: Params,
    private readonly ctx: Pick<
      ToolContext,
      'session' | 'signal' | 'callBudgetMs' | 'caller'
    >,
  ) {
    this.readsPages = !NEVER_READS.has(def.name)
    this.purpose = changesPage(def, args) ? 'change' : 'open'
    this.popupCursor = pageUiOf(ctx.session)?.popupCursor?.()
    this.session = this.gatedSession()
  }

  /** Asks about the address and page the call names, before it does anything. */
  async begin(): Promise<void> {
    if (RUNS_CODE.has(this.def.name)) {
      this.note(await this.gate.admitCode(this.waitOptions()))
    }
    const { url, page } = this.args
    if (typeof url === 'string' && !URL_IS_NOT_OPENED.has(this.def.name)) {
      await this.admit(url)
    }
    if (typeof page !== 'number') return
    if (this.def.name === 'navigate') {
      // Leaving a page is not reading it; nav() checks where it leads.
      await this.touch(page)
    } else if (this.readsPages) {
      await this.admitPage(page)
    }
  }

  /**
   * Waits for navigations still held for an answer, then checks where the
   * call left its pages. Returns why the result must be withheld, if so.
   */
  async settle(): Promise<string | undefined> {
    if (this.watched.size > 0 && !this.def.annotations?.readOnlyHint) {
      await Bun.sleep(LATE_NAVIGATION_MS)
    }
    return await this.recheck()
  }

  /** settle() without the pause, for what was read after it. */
  async recheck(): Promise<string | undefined> {
    while (this.decisions.size > 0) await Promise.all(this.decisions)
    for (const [pageId, before] of this.touched) {
      const now = await this.addresses(pageId)
      for (const url of new Set([...now, ...(this.shown.get(pageId) ?? [])])) {
        // A page it was on already was asked about if the call read it. If it
        // did not, the tab only stayed there: its new address was a download,
        // or the server sent no page.
        if (before.includes(url)) continue
        if (this.opened.has(pageId) && NEW_TAB_PAGE.test(url)) {
          await this.leave(pageId).catch(() => {})
          this.remarks.push(
            `The browser could not open that address in page ${pageId}, so the page is empty.`,
          )
          break
        }
        if (!this.gate.guards(url)) continue
        await this.keepOr(url, async () => {
          // The page can have moved on while the user thought about it. It
          // stays there, unless that needs a yes nobody was asked for.
          const current = await this.addresses(pageId).catch(() => [url])
          const known = [...before, ...now]
          const mustLeave = current.some(
            (at) => at === url || (!known.includes(at) && this.gate.guards(at)),
          )
          if (mustLeave) await this.leave(pageId)
        })
      }
    }
    for (const pageId of this.read) {
      // A page it had to leave may not be gone yet; its frames do not matter.
      if (this.refusal) break
      try {
        await this.admitFrames(pageId, await this.addresses(pageId), true)
      } catch (error) {
        if (!(error instanceof PageGateRefusal)) throw error
        this.refusal ??= error.message
      }
    }
    for (const popup of this.newPopups()) {
      await this.keepOr(popup.url, async () => {
        if (!popup.targetId) return
        await this.ctx.session.protocol.Target.closeTarget({
          targetId: popup.targetId,
        })
      })
    }
    return this.refusal
  }

  async dispose(): Promise<void> {
    for (const stop of this.unsubscribe.splice(0)) stop()
    const watches = [...this.watched.values()]
    this.watched.clear()
    await Promise.all(
      watches.map((watch) => watch.then((stop) => stop()).catch(() => {})),
    )
  }

  private waitOptions() {
    const { signal, callBudgetMs } = this.ctx
    return {
      signal,
      ...(callBudgetMs !== undefined && {
        budgetMs: Math.max(0, callBudgetMs - (Date.now() - this.startedAt)),
      }),
    }
  }

  private note(note: string | undefined): void {
    if (note) this.notes.push(note)
  }

  private async admit(
    url: string,
    options: Pick<PageGateAdmitOptions, 'embeddedIn' | 'purpose'> = {},
  ): Promise<void> {
    if (!this.gate.guards(url, options.purpose)) return
    noteOutputSource(url)
    this.note(await this.gate.admit(url, { ...this.waitOptions(), ...options }))
  }

  /**
   * Allows sending `files` on `session`, to the document that holds `taker`,
   * and returns the paths to send. This runs right before they are sent: which
   * frame a click on an upload button ends in is not known any earlier.
   */
  private async admitFiles(
    files: readonly string[],
    session: ProtocolApi,
    pageId: number | undefined,
    taker?: FileTaker,
  ): Promise<string[]> {
    if (files.length === 0) return []
    let asked: { who: string; files: string[] } | undefined
    // The page can move on while the user thinks about the question.
    for (;;) {
      const receiver = await within(
        FRAMES_ANSWER_MS,
        fileReceiver(this.ctx.session, session, pageId, taker),
      )
      if (receiver === 'late' || receiver === undefined) {
        throw new PageGateRefusal(
          'Nothing was uploaded: the page did not say which website would get the file. Wait until it has loaded, take a new snapshot, then try again.',
        )
      }
      if (receiver === 'gone') {
        throw new PageGateRefusal(
          'Nothing was uploaded: the page or frame with this upload field has moved on, so the field is gone. Take a new snapshot, then try again.',
        )
      }
      const who = receiver.site ?? receiver.document
      if (asked?.who === who) return asked.files
      const answer = await this.gate.admitFiles(files, {
        ...this.waitOptions(),
        receiver,
        downloaded: this.ownDownloads(),
      })
      this.note(answer.note)
      asked = { who, files: answer.files }
    }
  }

  /**
   * A page's connection for the tools that send files: they work as always,
   * but no file leaves without a yes. Dragged files go to `element`, because
   * `drop` lets go only once that element's window has seen them.
   */
  private sending(
    session: ProtocolApi,
    pageId: number,
    element?: FileTaker,
  ): ProtocolApi {
    const { DOM, Input } = session
    return overlay(session, {
      DOM:
        DOM &&
        overlay(DOM, {
          setFileInputFiles: async (
            params: Parameters<typeof DOM.setFileInputFiles>[0],
          ) => {
            const files = await this.admitFiles(
              params.files,
              session,
              pageId,
              params,
            )
            return await DOM.setFileInputFiles({ ...params, files })
          },
        }),
      Input:
        Input &&
        overlay(Input, {
          dispatchDragEvent: async (
            params: Parameters<typeof Input.dispatchDragEvent>[0],
          ) => {
            const { data } = params
            if (!data.files?.length)
              return await Input.dispatchDragEvent(params)
            const files = await this.admitFiles(
              data.files,
              session,
              pageId,
              element ?? (await takerAt(session, params)),
            )
            return await Input.dispatchDragEvent({
              ...params,
              data: { ...data, files },
            })
          },
        }),
    })
  }

  /** Files the caller itself has downloaded, and may keep. */
  private ownDownloads(): { path: string; startedAt: number }[] {
    const { caller, session } = this.ctx
    const tracker = caller && downloadsOf(session)
    if (!tracker) return []
    return tracker.list().flatMap((record) => {
      const own =
        record.state === 'completed' &&
        record.fromWebsite &&
        record.agentId === caller.id
      return own && record.filePath
        ? [{ path: record.filePath, startedAt: record.startedAt }]
        : []
    })
  }

  /** Allows work on `pageId` as it is now: its address and its frames. */
  private async admitPage(
    pageId: number,
    purpose: PagePurpose = this.purpose,
  ): Promise<void> {
    const allowed = new Set<string>()
    let addresses = await this.touch(pageId)
    this.read.add(pageId)
    // The page can move on while the user thinks about the question.
    for (;;) {
      const open = addresses.filter(
        (url) => !allowed.has(url) && this.gate.guards(url, purpose),
      )
      if (open.length === 0) break
      for (const url of open) {
        await this.admit(url, { purpose })
        allowed.add(url)
      }
      addresses = await this.addresses(pageId)
    }
    if (addresses.every(isWebPage)) return
    await this.watch(pageId)
    // An open dialog keeps the page from answering until this call closes it;
    // settle() looks at the frames then.
    if (this.def.name === 'dialog') return
    // A tab the browser put to sleep shows no frames before it is loaded again.
    await this.ctx.session.pages.getSession(pageId).catch(() => {})
    await this.admitFrames(pageId, addresses)
  }

  /** A page that is no website may show local files, in frames and beside. */
  private async admitFrames(
    pageId: number,
    addresses: readonly string[],
    afterwards = false,
  ): Promise<void> {
    if (addresses.every(isWebPage)) return
    const shown = await within(
      FRAMES_ANSWER_MS,
      Promise.all([
        framedAddresses(this.ctx.session, pageId),
        shownFiles(this.ctx.session, pageId),
      ]),
    )
    if (shown === 'late' || shown === undefined) {
      const dialog = pageUiOf(this.ctx.session)?.pendingDialog?.(pageId)
      const [why, then] = dialog
        ? ['shows a dialog', 'Answer it with the dialog tool first']
        : ['is still loading', 'Wait until it has loaded']
      throw new PageGateRefusal(
        `Page ${pageId} ${why}, so Roo cannot tell yet whether it shows files on this computer. ${
          afterwards
            ? `The call was carried out, but its result is held back. ${then}, then look at the page; do not repeat the call.`
            : `The page was not read. ${then}, then try again.`
        }`,
      )
    }
    const [{ page, framed }, files] = shown
    for (const url of framed) await this.admit(url, { embeddedIn: page })
    if (!files) {
      throw new PageGateRefusal(
        `Page ${pageId} was not read: another page opened it, and Roo cannot tell which files on this computer it has painted. Open its address with navigate, then read it.`,
      )
    }
    const { why } = await this.admitShown(files, [page, ...framed])
    if (why) {
      throw new PageGateRefusal(
        `Page ${pageId} shows files the user did not allow, so it was not read. ${why} To read the page without them, open its address again with navigate.`,
      )
    }
  }

  /** Asks about the files that local pages show. */
  private async admitShown(
    files: readonly string[],
    pages: readonly string[],
  ): Promise<{ refused: string[]; why?: string }> {
    if (files.length === 0) return { refused: [] }
    const answer = await this.gate.admitShown(files, {
      ...this.waitOptions(),
      pages,
    })
    for (const url of files) {
      if (!answer.refused.includes(url)) noteOutputSource(url)
    }
    this.note(answer.note)
    return answer
  }

  /** Notes that this call works on `pageId`; returns its addresses now. */
  private async touch(pageId: number): Promise<string[]> {
    const addresses = await this.addresses(pageId)
    if (!this.touched.has(pageId)) {
      this.touched.set(pageId, addresses)
      this.followPage(pageId)
    }
    return addresses
  }

  /**
   * Where the page is going and what it shows until it gets there. The tab
   * reports one of the two and its history the other; which is which depends
   * on how the navigation was started.
   */
  private async addresses(pageId: number): Promise<string[]> {
    const { pages } = this.ctx.session
    const info = (await pages.refresh?.(pageId)) ?? pages.getInfo(pageId)
    if (!info) return []
    // A popup on its way to its first page has no history. What it shows until
    // then is an empty page, which its opener may have filled.
    const inHistory = await this.historyUrl(pageId).catch(() => undefined)
    return [...new Set([info.url, inHistory || 'about:blank'])]
  }

  private async historyUrl(pageId: number): Promise<string | undefined> {
    const { session } = await this.ctx.session.pages.getSession(pageId, {
      allowUnresponsive: true,
    })
    const { currentIndex, entries } = await session.Page.getNavigationHistory()
    return entries[currentIndex]?.url
  }

  /** Remembers every page the tab shows until the call ends. */
  private followPage(pageId: number): void {
    const shown = new Set<string>()
    const stop = pageUiOf(this.ctx.session)?.onPageEvent?.(
      pageId,
      'Page.frameNavigated',
      (params) => {
        const { frame } = params as {
          frame?: { url?: string; parentId?: string }
        }
        if (frame?.url && !frame.parentId) shown.add(frame.url)
      },
    )
    if (!stop) return
    this.shown.set(pageId, shown)
    this.unsubscribe.push(stop)
  }

  /** Admits `url`, or undoes what opened it and records why. */
  private async keepOr(
    url: string,
    undo: () => Promise<unknown>,
  ): Promise<void> {
    try {
      await this.admit(url)
    } catch (error) {
      await undo().catch(() => {})
      if (!(error instanceof PageGateRefusal)) throw error
      this.refusal ??= error.message
    }
  }

  /**
   * Back to the last page that needs no yes, or to an empty one. A tab that
   * is not the caller's was moved by the user, so it stays where it is.
   */
  private async leave(pageId: number): Promise<void> {
    const { caller } = this.ctx
    const tabId = this.ctx.session.pages.getInfo(pageId)?.tabId
    if (caller && tabId !== undefined) {
      const owner = tabOwnershipOf(this.ctx.session).view(tabId, caller)
      if (owner.kind !== 'you') return
    }
    const { session } = await this.ctx.session.pages.getSession(pageId, {
      allowUnresponsive: true,
    })
    const { currentIndex, entries } = await session.Page.getNavigationHistory()
    const earlier = entries
      .slice(0, currentIndex)
      .reverse()
      .find((entry) => !this.gate.guards(entry.url))
    if (earlier) {
      await session.Page.navigateToHistoryEntry({ entryId: earlier.id })
    } else {
      await session.Page.navigate({ url: 'about:blank' })
    }
  }

  private newPopups() {
    const tracker = pageUiOf(this.ctx.session)
    if (!tracker || this.popupCursor === undefined) return []
    return tracker
      .popupsSince(this.popupCursor)
      .filter(
        (popup) =>
          popup.openerPageId !== undefined &&
          this.touched.has(popup.openerPageId) &&
          this.gate.guards(popup.url),
      )
  }

  /**
   * Holds navigations to local files in `pageId` until the user answers, for
   * as long as this call runs. The browser refuses them to websites, so only
   * other pages are watched.
   */
  private async watch(pageId: number, opensFile = false): Promise<void> {
    // Best effort: without it admitFrames() still sees what is showing.
    if (opensFile) {
      await followParts(this.ctx.session, pageId).catch(() => undefined)
    }
    let watch = this.watched.get(pageId)
    if (!watch) {
      watch = this.startWatch(pageId)
      this.watched.set(pageId, watch)
      // The next look at the page tries again.
      watch.catch(() => this.watched.delete(pageId))
    }
    await watch
  }

  /**
   * Throws if the page cannot be watched, and then the call must not go on: a
   * file opened now could load others that nobody was asked about.
   */
  private async startWatch(pageId: number): Promise<() => Promise<void>> {
    const browser = this.ctx.session
    const connection = browser.protocol as WatchConnection | undefined
    const targetId = browser.pages.getInfo(pageId)?.targetId
    if (!connection?.onSessionEvent || !targetId) return async () => {}
    // Popups are only reported with their target once discovery is on.
    await pageUiOf(browser)?.ensureTargetDiscovery?.()
    const { sessionId } = await connection.Target.attachToTarget({
      targetId,
      flatten: true,
    })
    const session = connection.session(sessionId)
    const decide = (paused: PausedRequest) => {
      const inFrame =
        paused.frameId !== undefined && paused.frameId !== targetId
      const { resourceType = 'Document' } = paused
      const decision =
        resourceType === 'Document'
          ? this.decide(session, paused, inFrame ? pageId : null)
          : this.decideParts(session, paused, pageId)
      this.decisions.add(decision)
      void decision.finally(() => this.decisions.delete(decision))
    }
    /** Held before the watch was sure to work. */
    const early: PausedRequest[] = []
    let take = (paused: PausedRequest) => {
      early.push(paused)
    }
    const unsubscribe = connection.onSessionEvent(
      'Fetch.requestPaused',
      (params, from) => {
        if (from !== sessionId) return
        take(params as PausedRequest)
      },
    )
    const stop = async () => {
      unsubscribe()
      await connection.Target.detachFromTarget({ sessionId })
    }
    try {
      await session.Fetch.enable({
        patterns: [{ urlPattern: 'file://*' }],
      })
    } catch (error) {
      // Letting go of the page would let what it holds load.
      const refusals: Promise<unknown>[] = []
      take = ({ requestId }) => {
        refusals.push(
          session.Fetch.failRequest({
            requestId,
            errorReason: 'Aborted',
          }).catch(() => {}),
        )
      }
      early.forEach(take)
      // Also those that come while it waits.
      for (const refusal of refusals) await refusal
      await stop().catch(() => {})
      throw error
    }
    take = decide
    early.forEach(decide)
    return stop
  }

  /** `framedBy` is the page whose frame asks, null for the page itself. */
  private async decide(
    session: ProtocolApi,
    { requestId, request }: PausedRequest,
    framedBy: number | null,
  ): Promise<void> {
    try {
      const page = framedBy === null ? [] : await this.addresses(framedBy)
      // On its way elsewhere, it is not certain which page the frame is in.
      const embeddedIn = page.length === 1 ? page[0] : undefined
      await this.admit(request.url, { embeddedIn })
      await session.Fetch.continueRequest({ requestId })
    } catch (error) {
      if (error instanceof PageGateRefusal) this.refusal ??= error.message
      // Aborted keeps the page that is showing instead of an error page.
      await session.Fetch.failRequest({
        requestId,
        errorReason: 'Aborted',
      }).catch(() => {})
    }
  }

  /**
   * A file the page wants to show. After a no it is left out and the rest of
   * the page can still be read.
   */
  private async decideParts(
    session: ProtocolApi,
    request: PausedRequest,
    pageId: number,
  ): Promise<void> {
    const waiting = this.wanted.get(pageId)
    if (waiting) {
      waiting.push(request)
      return
    }
    const wanted = [request]
    this.wanted.set(pageId, wanted)
    await Bun.sleep(ASKED_TOGETHER_MS)
    this.wanted.delete(pageId)
    const files = [...new Set(wanted.map(({ request }) => request.url))]
    // Stopped, or the question could not be asked: nothing is shown.
    let refused = files
    try {
      const answer = await this.admitShown(files, await this.pagesIn(pageId))
      refused = answer.refused
      if (answer.why) {
        this.remarks.push(
          `Page ${pageId} is shown without some of its files. ${answer.why}`,
        )
      }
    } catch {}
    await Promise.all(
      wanted.map(({ requestId, request }) =>
        (refused.includes(request.url)
          ? session.Fetch.failRequest({ requestId, errorReason: 'Aborted' })
          : session.Fetch.continueRequest({ requestId })
        ).catch(() => {}),
      ),
    )
  }

  /** The page and what it frames, as far as it can tell while it loads. */
  private async pagesIn(pageId: number): Promise<string[]> {
    const shown = await within(
      FRAMES_ANSWER_MS,
      framedAddresses(this.ctx.session, pageId),
    )
    if (shown === 'late' || shown === undefined) {
      return await this.addresses(pageId)
    }
    return [shown.page, ...shown.framed]
  }

  private gatedSession(): BrowserSession {
    const base = this.ctx.session
    const script = RUNS_CODE.has(this.def.name)
    const sends = SENDS_FILES.has(this.def.name)
    const read = (pageId: number) =>
      this.readsPages ? this.admitPage(pageId) : Promise.resolve()
    // A script reaches every property of what it is given, private ones too,
    // so it gets views that show methods and plain values only. Built-in tools
    // key per-browser state by the objects behind the session.
    const view = script ? methodsOnly : overlay
    const pages =
      typeof base.pages === 'object' && base.pages !== null
        ? this.gatedPages(base.pages, read, script)
        : base.pages
    const overrides: Record<string, unknown> = {
      pages,
      observe: (pageId: number) => {
        const observer = base.observe(pageId)
        /** Answers at once, so it cannot wait for the page's check itself. */
        const ownFrameSession = (frameId: string) => {
          const own = observer.ownFrameSession(frameId)
          if (!own) return undefined
          if (script) return this.gatedApi(own, { pageId })
          return sends ? this.sending(own, pageId) : own
        }
        if (!script && !sends) {
          return overlay(
            checkedMethods(observer, () => read(pageId)),
            { ownFrameSession },
          )
        }
        if (!script) {
          const files = overlay(observer, {
            resolveRef: async (ref: string) => {
              const element = await observer.resolveRef(ref)
              const { session, backendNodeId } = element
              return {
                ...element,
                session: this.sending(session, pageId, { backendNodeId }),
              }
            },
            frameSession: async (frameId: string | undefined) =>
              this.sending(await observer.frameSession(frameId), pageId),
          })
          return overlay(
            checkedMethods(files, () => read(pageId)),
            { ownFrameSession },
          )
        }
        return checkedMethods(
          methodsOnly(observer, {
            // All three hand out a connection to the page or a frame in it.
            ownFrameSession,
            resolveRef: async (ref: string) => {
              const element = await observer.resolveRef(ref)
              return {
                ...element,
                session: this.gatedApi(element.session, { pageId }),
              }
            },
            frameSession: async (frameId: string | undefined) =>
              this.gatedApi(await observer.frameSession(frameId), { pageId }),
          }),
          () => read(pageId),
        )
      },
      input: (pageId: number) => {
        const input = base.input(pageId)
        /** Allows what an upload sends, and returns its arguments. */
        const send = async (method: string, args: unknown[]) => {
          if (method !== 'uploadFile') return args
          const [target, files] = args
          const { session, backendNodeId } =
            typeof target === 'string'
              ? await base.observe(pageId).resolveRef(target)
              : {
                  session: await this.pageSession(pageId),
                  backendNodeId: Number(target),
                }
          const allowed = await this.admitFiles(
            stringsIn(files),
            session,
            pageId,
            { backendNodeId },
          )
          return [target, allowed]
        }
        if (!script) {
          return checkedMethods(input, async (method, args) => {
            await read(pageId)
            return await send(method, args)
          })
        }
        const methods = methodsOnly(input, {
          // Hands out the connection of the page or of a frame in it.
          focusedNode: async () => {
            const node = await input.focusedNode()
            return (
              node && {
                ...node,
                session: this.gatedApi(node.session, { pageId }),
              }
            )
          },
        })
        return checkedMethods(methods, async (method, args) => {
          await this.admitPage(
            pageId,
            INPUT_LOOKS_AROUND.has(method) ? 'open' : 'change',
          )
          return await send(method, args)
        })
      },
      nav: (pageId: number) =>
        checkedMethods(view(base.nav(pageId), {}), async (method, args) => {
          if (method === 'goto') {
            const url = String(args[0])
            if (SCRIPT_ADDRESS.test(url)) {
              await this.admitPage(pageId, 'change')
              return
            }
            await this.touch(pageId)
            await this.admitDestination(pageId, url)
            return
          }
          await this.touch(pageId)
          if (method === 'reload') await read(pageId)
          else await this.admitHistoryStep(pageId, method === 'back' ? -1 : 1)
        }),
      runFirstInCrossOriginFrames: async (pageId: number, source: string) => {
        await (script ? this.admitPage(pageId, 'change') : read(pageId))
        return await base.runFirstInCrossOriginFrames(pageId, source)
      },
      screenshot: async (...args: Parameters<BrowserSession['screenshot']>) => {
        await read(args[0])
        return await base.screenshot(...args)
      },
      screenshotForTarget: async (
        ...args: Parameters<BrowserSession['screenshotForTarget']>
      ) => {
        await read(args[0])
        return await base.screenshotForTarget(...args)
      },
      cdp: async (method: string, params?: Params, sessionId?: string) => {
        const allowed = await this.admitRaw(method, params, { sessionId })
        return await base.cdp(method, allowed, sessionId)
      },
      cdpJson: async (method: string, json: string, sessionId?: string) => {
        const allowed = await this.admitRawJson(method, json, { sessionId })
        return await base.cdpJson(method, allowed, sessionId)
      },
      cdpJsonForPage: async (pageId: number, method: string, json: string) => {
        await this.touch(pageId)
        const allowed = await this.admitRawJson(method, json, { pageId })
        return await base.cdpJsonForPage(pageId, method, allowed)
      },
    }
    if (script) {
      const { windows } = base
      if (windows) overrides.windows = methodsOnly(windows)
      for (const property of ['protocol', 'connection'] as const) {
        const connection = (base as unknown as Record<string, unknown>)[
          property
        ]
        if (connection) {
          overrides[property] = this.gatedConnection(connection as object)
        }
      }
    }
    return view(base, overrides)
  }

  private gatedPages(
    base: BrowserSession['pages'],
    read: (pageId: number) => Promise<void>,
    script: boolean,
  ): BrowserSession['pages'] {
    const overrides: Record<string, unknown> = {
      newPage: async (...args: Parameters<typeof base.newPage>) => {
        await this.admit(args[0])
        // A file opens in an empty page, so that what it shows can be held.
        const [url, options] = args
        const local = isFile(url)
        const pageId = await base.newPage(local ? 'about:blank' : url, options)
        this.touched.set(pageId, [])
        if (local) {
          await this.watch(pageId, true)
          // A file that cannot be shown leaves the browser's error page.
          await this.ctx.session
            .nav(pageId)
            .goto(url)
            .catch(() => {})
        }
        if (!this.gate.guards(args[0]) && !NEW_TAB_PAGE.test(args[0])) {
          this.opened.add(pageId)
        }
        return pageId
      },
      getSession: async (...args: Parameters<typeof base.getSession>) => {
        await read(args[0])
        const page = await base.getSession(...args)
        if (!script) {
          return SENDS_FILES.has(this.def.name)
            ? { ...page, session: this.sending(page.session, args[0]) }
            : page
        }
        return {
          ...page,
          session: this.gatedApi(page.session, { pageId: args[0] }),
        }
      },
    }
    if (!script) return overlay(base, overrides)
    return methodsOnly(base, {
      ...overrides,
      getAttachedSession: (pageId: number) => {
        const session = base.getAttachedSession(pageId)
        return session && this.gatedApi(session, { pageId })
      },
    })
  }

  private async admitHistoryStep(pageId: number, step: 1 | -1): Promise<void> {
    const { session } = await this.ctx.session.pages.getSession(pageId, {
      allowUnresponsive: true,
    })
    const { currentIndex, entries } = await session.Page.getNavigationHistory()
    const entry = entries[currentIndex + step]
    if (entry) await this.admitDestination(pageId, entry.url)
  }

  /** Allows opening `url` in a page; what a file there shows is held. */
  private async admitDestination(
    pageId: number | undefined,
    url: string,
  ): Promise<void> {
    await this.admit(url)
    if (!isFile(url)) return
    if (pageId === undefined) {
      throw new PageGateRefusal(
        `${url} was not opened: Roo cannot tell which tab would show it, so it cannot ask about the other files it shows. Open it with navigate.`,
      )
    }
    await this.watch(pageId, true)
  }

  /**
   * The checks for a raw protocol command, on the browser or one page. Returns
   * the parameters to send: a command with files gets the real paths.
   */
  private async admitRaw(
    method: string,
    given: Params | undefined,
    on: { sessionId?: string; pageId?: number; api?: ProtocolApi } = {},
  ): Promise<Params | undefined> {
    const params = given ?? {}
    const { url, targetId } = params
    const purpose = RAW_READS.test(method) ? 'open' : 'change'
    const script = typeof url === 'string' && SCRIPT_ADDRESS.test(url)
    if (RAW_NAVIGATIONS.has(method)) {
      const pageId = await this.rawPage(on)
      if (pageId !== undefined) await this.touch(pageId)
      // The browser goes by the entry, whatever address comes with it.
      const to =
        method === 'Page.navigate'
          ? url
          : await this.historyEntry(params.entryId, on)
      if (typeof to === 'string') await this.admitDestination(pageId, to)
    } else if (typeof url === 'string') await this.admit(url)
    if (HOUSEKEEPING.has(method) && !script) return given
    if (typeof targetId === 'string') {
      await this.admitTarget({ targetId }, undefined, purpose)
    }
    if (on.pageId !== undefined) await this.admitPage(on.pageId, purpose)
    // Target.sendMessageToTarget names its session in the parameters.
    const session = on.sessionId ?? params.sessionId
    if (typeof session === 'string') {
      await this.admitTarget({}, session, purpose)
    }
    const { files, data } = params
    const dragged = data as Params | null | undefined
    const allow = async (paths: unknown) =>
      await this.admitRawFiles(stringsIn(paths), params, on, session)
    return {
      ...params,
      ...(stringsIn(files).length > 0 && { files: await allow(files) }),
      ...(stringsIn(dragged?.files).length > 0 && {
        data: { ...dragged, files: await allow(dragged?.files) },
      }),
    }
  }

  private async admitRawJson(
    method: string,
    json: string,
    on: { sessionId?: string; pageId?: number },
  ): Promise<string> {
    const params = parseParams(json)
    const allowed = await this.admitRaw(method, params, on)
    // Bad JSON is left for the browser connection to report.
    return params ? JSON.stringify(allowed) : json
  }

  /** The files in a raw command. Where dragged ones land is not looked up. */
  private async admitRawFiles(
    files: readonly string[],
    params: Params,
    { pageId, api }: { pageId?: number; api?: ProtocolApi },
    sessionId: unknown,
  ): Promise<string[]> {
    const taker = params.data ? undefined : (params as FileTaker)
    if (pageId !== undefined) {
      // A frame of the page can have a connection of its own.
      const session = api ?? (await this.pageSession(pageId))
      return await this.admitFiles(files, session, pageId, taker)
    }
    if (typeof sessionId !== 'string') {
      throw new PageGateRefusal(
        'Nothing was uploaded: a command that sends files needs the session of the page that gets them.',
      )
    }
    const { cdp, pages } = this.ctx.session
    const target = await this.targetOf({}, sessionId)
    const page = pages.getInfoByTarget?.(target?.targetId ?? '')
    const send = (method: string) => (command?: Params) =>
      cdp.call(this.ctx.session, method, command, sessionId)
    const session = {
      Page: {
        getFrameTree: send('Page.getFrameTree'),
        createIsolatedWorld: send('Page.createIsolatedWorld'),
      },
      Runtime: {
        evaluate: send('Runtime.evaluate'),
        callFunctionOn: send('Runtime.callFunctionOn'),
      },
      DOM: {
        describeNode: send('DOM.describeNode'),
        resolveNode: send('DOM.resolveNode'),
      },
    } as unknown as ProtocolApi
    return await this.admitFiles(files, session, page?.pageId, taker)
  }

  private async pageSession(pageId: number): Promise<ProtocolApi> {
    const { pages } = this.ctx.session
    return (await pages.getSession(pageId, { allowUnresponsive: true })).session
  }

  /** The page a raw command goes to, if it is a tab's own. */
  private async rawPage({
    pageId,
    sessionId,
  }: {
    sessionId?: string
    pageId?: number
  }): Promise<number | undefined> {
    if (pageId !== undefined || sessionId === undefined) return pageId
    const target = await this.targetOf({}, sessionId)
    return (await this.pageOfTarget(target?.targetId))?.pageId
  }

  /** The address of an entry in the history of a raw command's page. */
  private async historyEntry(
    entryId: unknown,
    { pageId, sessionId }: { sessionId?: string; pageId?: number },
  ): Promise<string | undefined> {
    const browser = this.ctx.session
    const session =
      sessionId ??
      (pageId === undefined
        ? undefined
        : (await browser.pages.getSession(pageId, { allowUnresponsive: true }))
            .sessionId)
    if (session === undefined) return undefined
    const history = (await browser.cdp(
      'Page.getNavigationHistory',
      {},
      session,
    )) as { entries?: { id: number; url: string }[] }
    return history.entries?.find((entry) => entry.id === entryId)?.url
  }

  /** Allows work on a target a script names, or on the one of its session. */
  private async admitTarget(
    params: Params,
    sessionId: string | undefined,
    purpose: PagePurpose,
  ): Promise<void> {
    const browser = this.ctx.session
    const targetInfo = await this.targetOf(params, sessionId)
    if (targetInfo?.url) await this.admit(targetInfo.url, { purpose })
    if (!targetInfo?.targetId) return
    if (targetInfo.type === 'iframe') {
      if (sessionId === undefined || isWebPage(targetInfo.url ?? '')) return
      for (const url of await framedInSession(browser, sessionId)) {
        await this.admit(url)
      }
      return
    }
    // As a page it is judged by what it shows as well.
    const page = await this.pageOfTarget(targetInfo.targetId)
    if (page) await this.admitPage(page.pageId, purpose)
  }

  private async pageOfTarget(targetId: string | undefined) {
    if (targetId === undefined) return undefined
    const { pages } = this.ctx.session
    const find = async () =>
      (await pages.list()).find((page) => page.targetId === targetId)
    return pages.getInfoByTarget?.(targetId) ?? (await find())
  }

  private async targetOf(params: Params, sessionId: string | undefined) {
    const { targetInfo } = (await this.ctx.session.cdp(
      'Target.getTargetInfo',
      params,
      sessionId,
    )) as { targetInfo?: { url?: string; targetId?: string; type?: string } }
    return targetInfo
  }

  /** `run`'s view of the browser connection: every command is checked. */
  private gatedConnection(connection: object): object {
    const raw = connection as {
      session(sessionId: string): ProtocolApi
      rawSend: AnyFunction
      rawSendJson: AnyFunction
      isConnected: AnyFunction
      connectionEpoch: AnyFunction
      onSessionEvent: AnyFunction
    }
    return this.gatedApi(
      connection as ProtocolApi,
      {},
      {
        session: (sessionId: string) =>
          this.gatedApi(raw.session(sessionId), { sessionId }),
        rawSend: async (
          method: string,
          params?: Params,
          sessionId?: string,
        ) => {
          const allowed = await this.admitRaw(method, params, { sessionId })
          return await raw.rawSend(method, allowed, sessionId)
        },
        rawSendJson: async (
          method: string,
          json: string,
          sessionId?: string,
        ) => {
          const allowed = await this.admitRawJson(method, json, { sessionId })
          return await raw.rawSendJson(method, allowed, sessionId)
        },
        isConnected: () => raw.isConnected(),
        connectionEpoch: () => raw.connectionEpoch(),
        onSessionEvent: (...args: unknown[]) => raw.onSessionEvent(...args),
      },
    )
  }

  /** The protocol's domains with every command checked, and nothing else. */
  private gatedApi(
    api: ProtocolApi,
    on: { sessionId?: string; pageId?: number },
    overrides: Record<string, unknown> = {},
  ): ProtocolApi {
    return new Proxy(Object.create(null) as ProtocolApi, {
      get: (_, domain) => {
        if (typeof domain !== 'string') return undefined
        if (Object.hasOwn(overrides, domain)) return overrides[domain]
        // Domains are capitalised; the connection's own socket is not one.
        if (!/^[A-Z]/.test(domain)) return undefined
        const commands = Reflect.get(api, domain, api)
        if (!commands || typeof commands !== 'object') return undefined
        return checkedMethods(commands, async (command, args) => [
          await this.admitRaw(
            `${domain}.${command}`,
            args[0] as Params | undefined,
            { ...on, api },
          ),
        ])
      },
    })
  }
}

/** Whether the call clicks, types or runs a script in the page it names. */
function changesPage(
  def: Pick<ToolDefinition, 'name' | 'annotations'>,
  args: Params,
): boolean {
  // A script's commands are judged one by one, and a navigation by address.
  if (RUNS_CODE.has(def.name) || def.name === 'navigate') return false
  if (def.name === 'console') return args.action === 'logpoint'
  if (!drivesPage(def, args)) return false
  const how =
    def.name === 'act'
      ? args.kind
      : def.name === 'computer'
        ? args.action
        : undefined
  return !LOOKS_AROUND.has(how)
}

/** `work`, undefined if it fails, or 'late' once `ms` have passed. */
async function within<T>(
  ms: number,
  work: Promise<T>,
): Promise<T | 'late' | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work.catch(() => undefined),
      new Promise<'late'>((resolve) => {
        timer = setTimeout(() => resolve('late'), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** `target` with some members replaced; the rest stay bound to it. */
function overlay<T extends object>(
  target: T,
  overrides: Record<string, unknown>,
): T {
  return new Proxy(target, {
    get(_, property) {
      if (typeof property === 'string' && property in overrides) {
        return overrides[property]
      }
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

/**
 * A view of `target` for a script: its methods and plain values. The objects
 * it is built from stay hidden, and so does `target` itself.
 */
function methodsOnly<T extends object>(
  target: T,
  overrides: Record<string, unknown> = {},
): T {
  return new Proxy(Object.create(null) as T, {
    get(_, property) {
      if (typeof property === 'string' && Object.hasOwn(overrides, property)) {
        return overrides[property]
      }
      if (property === 'constructor') return undefined
      const value = Reflect.get(target, property, target)
      if (typeof value === 'function') return value.bind(target)
      return typeof value === 'object' ? undefined : value
    },
  })
}

/**
 * `target` with every method waiting for `check`, which may answer with other
 * arguments to use; `on` only subscribes.
 */
function checkedMethods<T extends object>(
  target: T,
  check: (method: string, args: unknown[]) => Promise<unknown>,
): T {
  return new Proxy(target, {
    get(_, property) {
      const value = Reflect.get(target, property, target)
      if (typeof value !== 'function') return value
      if (property === 'on') return value.bind(target)
      return async (...args: unknown[]) => {
        const allowed = await check(String(property), args)
        return await Reflect.apply(
          value as AnyFunction,
          target,
          Array.isArray(allowed) ? allowed : args,
        )
      }
    },
  })
}

/** An address that opens a file; other spellings are watched once open. */
function isFile(url: string): boolean {
  return /^\s*file:/i.test(url)
}

function stringsIn(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : []
}

/** Undefined for bad JSON. */
function parseParams(json: string): Params | undefined {
  try {
    return (JSON.parse(json) as Params) ?? {}
  } catch {
    return undefined
  }
}
