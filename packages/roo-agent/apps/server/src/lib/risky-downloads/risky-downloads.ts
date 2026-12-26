/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { BrowserSession } from '@roo/browser-core/core/session'
import { tabOwnershipOf } from '@roo/browser-core/core/tab-ownership'
import {
  type DownloadRecord,
  type DownloadTracker,
  tabsBehind,
} from '@roo/browser-mcp/tools/downloads-tracker'
import { pageUiOf } from '@roo/browser-mcp/tools/page-ui-notes'
import {
  mayBeHarmful,
  shownFilename,
} from '@roo/shared/constants/risky-file-types'
import type { ChatAccessMode } from '@roo/shared/schemas/agent'
import {
  type AskUserBroker,
  type AskUserResponse,
  askUserBroker,
} from '../ask-user/ask-user-broker'

/**
 * What happens when an agent downloads a file that may be harmful:
 *
 *   browser reports a download -> mayBeHarmful(name)? -> whose tab is it?
 *     the user's                -> nothing, it is their own download
 *     agent in Full access      -> keep it, and say so in the chat
 *     agent in Auto or Manual   -> ask (the card ask_user shows)
 *                                    yes -> keep it
 *                                    no, Stop, nobody there -> remove it
 *     outside program, no chat  -> keep it, and say so in the call's result
 *     run that has just ended   -> the same, in a short run of the same chat
 *
 * It hangs on the browser's download events rather than on tools, because a
 * click, a navigation, a script, a playbook step or a page's own timer can
 * all start one, and the real file name is only known by then. The file may
 * already be arriving while the user is asked, so a no deletes it. Tools wait
 * for the answer (report, refusal) before the agent gets a result.
 *
 * The browser may hold a file behind a warning of its own. Keeping a file
 * also releases it there (tracker.release), but only when the user said yes
 * or it surely is the agent's: never the user's own, and never after a no.
 */

/** The conversation run a download belongs to. */
export interface DownloadRun {
  conversationId: string
  runId: string
  accessMode: ChatAccessMode
  /** False for a scheduled task: a question would never be seen. */
  attended: boolean
  /** Stop: withdraws the question. */
  signal: AbortSignal
  /** Shows the user a message in the chat; false when that is not possible. */
  tell(markdown: string): boolean
}

export interface RiskyDownloadsDeps {
  session: BrowserSession
  tracker: DownloadTracker
  /**
   * The live run of the owner of a tab, `outside` for a program without a
   * conversation, undefined when the owner is not working any more.
   */
  runOf(ownerId: string): DownloadRun | 'outside' | undefined
  broker?: AskUserBroker
}

/** A run that has ended, and how to say or ask something in its chat. */
export interface EndedRun {
  accessMode: ChatAccessMode
  /**
   * Runs `work` as a run of the same conversation, without any model. False
   * when that is not possible, for example because the chat was deleted.
   */
  reopen(work: () => Promise<void>): Promise<boolean>
}

interface WatchedRun extends EndedRun {
  ownerId: string
  /** Its tabs, and whether the user has done something there since. */
  tabs: Map<number, { used: boolean }>
  stop(): void
}

/** Overridable in tests only. */
export const lateDownloads = {
  /**
   * How long after a run its tabs are watched: for pages that say "your
   * download starts in a few seconds", or prepare the file first.
   */
  watchMs: 60_000,
  /** What the user did is reported a moment after the download it started. */
  settleMs: 250,
  /** Leaves an open side panel time to pick up a run that only tells. */
  noticeMs: 3_000,
}

/** Tabs watched after one run; more are not worth the work. */
const MAX_WATCHED_TABS = 20

interface WaitOptions {
  signal?: AbortSignal
  budgetMs?: number
}

interface Verdict {
  kept: boolean
  /** For the agent. */
  message: string
}

/** The agent a download belongs to. */
interface Owner {
  id: string
  /** Its script was running, but the tab is not known to be the agent's. */
  guessed?: boolean
  /** Set when its run had ended before the download began. */
  ended?: EndedRun
}

/** One risky download by an agent, until its outcome has been reported. */
interface Case {
  /** Undefined: it turned out to be the user's own. */
  owner: Promise<Owner | undefined>
  verdict: Promise<Verdict | undefined>
}

/**
 * A tab can start its download before the agent's claim on it is recorded
 * (opening a tab straight on a file), so an unclaimed tab is looked at again.
 */
const OWNER_RETRY_MS = [0, 200, 600]

/** A script's download can begin just after the script has returned. */
const SCRIPT_GRACE_MS = 2_000

/** Answers remembered over all runs; the oldest belong to finished ones. */
const MAX_ANSWERS = 200

export class RiskyDownloads {
  private readonly cases = new Map<string, Case>()
  /** Answers by run and file, so one file is asked about once per run. */
  private readonly answers = new Map<
    string,
    Promise<AskUserResponse | undefined>
  >()
  private readonly broker: AskUserBroker
  /** Scripts running now, oldest first (see whileScriptRuns). */
  private readonly scripts: Array<{ ownerId: string }> = []
  /** Runs that have just ended, by owner (see watchAfter). */
  private readonly ended = new Map<string, WatchedRun>()

  constructor(private readonly deps: RiskyDownloadsDeps) {
    this.broker = deps.broker ?? askUserBroker
    deps.tracker.onStart((record) => {
      if (mayBeHarmful(record.suggestedFilename)) this.open(record)
    })
    deps.tracker.onHeld((record) => {
      if (!mayBeHarmful(record.suggestedFilename)) void this.freeHeld(record)
    })
  }

  /**
   * Has the browser report downloads and the tabs pages open; needed before
   * anything can start one.
   */
  async watch(): Promise<void> {
    await Promise.all([
      this.deps.tracker.ensureEvents(),
      pageUiOf(this.deps.session)?.ensureTargetDiscovery?.(),
    ])
  }

  /**
   * Runs an agent's script. It can send the browser any command, so it can
   * start a download in a tab no agent owns; while it runs, a download from
   * such a tab counts as this agent's.
   */
  async whileScriptRuns<T>(
    ownerId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const script = { ownerId }
    this.scripts.push(script)
    try {
      return await work()
    } finally {
      setTimeout(
        () => this.scripts.splice(this.scripts.indexOf(script), 1),
        SCRIPT_GRACE_MS,
      ).unref()
    }
  }

  /**
   * Keeps looking after the tabs of a run that has ended, for a short while:
   * a page can start the download the agent clicked on seconds later. A tab
   * is the user's from the moment they do anything in it.
   */
  async watchAfter(ownerId: string, run: EndedRun): Promise<void> {
    this.ended.get(ownerId)?.stop()
    const stops: Array<() => void> = []
    let over = false
    const watched: WatchedRun = {
      ...run,
      ownerId,
      tabs: new Map(),
      stop: () => {
        over = true
        clearTimeout(timer)
        if (this.ended.get(ownerId) === watched) this.ended.delete(ownerId)
        for (const stop of stops.splice(0)) stop()
      },
    }
    const timer = setTimeout(watched.stop, lateDownloads.watchMs)
    timer.unref()
    this.ended.set(ownerId, watched)
    await Promise.all(
      (await this.pagesOf(ownerId)).map(async ({ pageId, tabId }) => {
        // Counted from the first moment, before the watch itself is ready.
        const tab = { used: false }
        watched.tabs.set(tabId, tab)
        const use = () => {
          tab.used = true
        }
        const stop = await this.deps.session
          .watchUserInput(pageId, use)
          .catch(() => undefined)
        // Without the watch, a download of the user could be taken for the
        // agent's.
        if (!stop) use()
        else if (over) stop()
        else stops.push(stop)
      }),
    )
  }

  /** The pages of an owner's tabs, and of the tabs those have opened. */
  private async pagesOf(
    ownerId: string,
  ): Promise<Array<{ pageId: number; tabId: number }>> {
    const { session } = this.deps
    const ownership = tabOwnershipOf(session)
    const listed = await session.pages.list().catch(() => [])
    const pages = new Map<number, { pageId: number; tabId: number }>()
    for (const { pageId } of listed) {
      const info = session.pages.getInfo(pageId)
      if (info && ownership.get(info.tabId)?.ownerId === ownerId) {
        pages.set(pageId, info)
      }
    }
    // Oldest first, so a tab opened by an opened tab is found as well.
    for (const popup of pageUiOf(session)?.recentPopups() ?? []) {
      const page =
        popup.targetId === undefined
          ? undefined
          : session.pages.getInfoByTarget(popup.targetId)
      if (!page || !pages.has(popup.openerPageId ?? -1)) continue
      if (!ownership.get(page.tabId)) pages.set(page.pageId, page)
    }
    return [...pages.values()].slice(-MAX_WATCHED_TABS)
  }

  /**
   * What to add to the result of a call by `ownerId`: the outcome of each of
   * its risky downloads, once. Waits for the user's answer.
   */
  async report(ownerId: string, options: WaitOptions): Promise<string[]> {
    const messages: string[] = []
    for (const [guid, entry] of [...this.cases]) {
      if ((await entry.owner)?.id !== ownerId) continue
      const message = await this.outcome(guid, entry, options)
      if (message) messages.push(message.text)
    }
    return messages
  }

  /** Why the download `guid` may not be used, or undefined when it may. */
  async refusal(
    guid: string,
    options: WaitOptions,
  ): Promise<string | undefined> {
    const entry = this.cases.get(guid)
    if (!entry) return undefined
    const verdict = await within(entry.verdict, options)
    if (verdict === 'waiting') return this.stillWaiting(guid)
    if (!verdict || verdict.kept) return undefined
    this.cases.delete(guid)
    return verdict.message
  }

  private async outcome(
    guid: string,
    entry: Case,
    options: WaitOptions,
  ): Promise<{ text: string } | undefined> {
    const verdict = await within(entry.verdict, options)
    if (verdict === 'waiting') return { text: this.stillWaiting(guid) }
    // Another call may have reported it while this one waited.
    if (!this.cases.delete(guid) || !verdict) return undefined
    return { text: verdict.message }
  }

  private stillWaiting(guid: string): string {
    const name = shownFilename(
      this.deps.tracker.get(guid)?.suggestedFilename ?? '',
    )
    return `Roo is asking the user whether to keep ${quote(name)}, because it may be harmful, and they have not answered yet. Call downloads action="wait" with guid "${guid}" now to keep waiting. Do not download it again.`
  }

  private open(record: DownloadRecord): void {
    const owner = this.ownerOf(record)
    const verdict = owner.then(
      (found) =>
        found &&
        (found.ended
          ? this.decideLate(record, found, found.ended)
          : this.decide(record, found)),
    )
    this.cases.set(record.guid, { owner, verdict })
    void owner.then((found) => {
      if (!found) this.cases.delete(record.guid)
    })
  }

  /**
   * A file with a harmless name that the browser holds all the same, such as
   * one fetched over an insecure connection. Where nothing is asked, the
   * agent's download goes on and the user is told; in Auto and Manual the
   * browser's own warning keeps waiting for the user.
   */
  private async freeHeld(record: DownloadRecord): Promise<void> {
    const owner = await this.ownerOf(record)
    const run = owner && !owner.guessed && this.deps.runOf(owner.id)
    if (!run || (run !== 'outside' && run.accessMode !== 'full')) return
    if (await this.deps.tracker.release(record.guid)) this.open(record)
  }

  /** The agent whose tab `record` came from; undefined for the user's own. */
  private async ownerOf(record: DownloadRecord): Promise<Owner | undefined> {
    const ownership = tabOwnershipOf(this.deps.session)
    const script = this.scripts.at(-1)
    for (const wait of OWNER_RETRY_MS) {
      if (wait) await Bun.sleep(wait)
      const { session, tracker } = this.deps
      const tabs = await tabsBehind(session, tracker, record)
      const claim = tabs
        .map((tabId) => ownership.get(tabId))
        .find((held) => held !== undefined)
      if (claim && !claim.mark && this.deps.runOf(claim.ownerId)) {
        return { id: claim.ownerId }
      }
      const ended = await this.endedRunOf(tabs)
      if (ended) return { id: ended.ownerId, ended }
      if (claim?.mark) return undefined
    }
    return script && { id: script.ownerId, guessed: true }
  }

  /**
   * The ended run a download from `tabs` belongs to. The nearest watched tab
   * decides: once the user has done something there, it is their download.
   */
  private async endedRunOf(
    tabs: readonly number[],
  ): Promise<WatchedRun | undefined> {
    for (const tabId of tabs) {
      for (const run of this.ended.values()) {
        const tab = run.tabs.get(tabId)
        if (!tab) continue
        await Bun.sleep(lateDownloads.settleMs)
        return tab.used ? undefined : run
      }
    }
    return undefined
  }

  /** decide(), when the run is over: in a short run of the same chat. */
  private async decideLate(
    record: DownloadRecord,
    owner: Owner,
    ended: EndedRun,
  ): Promise<Verdict | undefined> {
    // The user may have gone on with the chat, so a run may be live again.
    if (this.deps.runOf(owner.id)) return await this.decide(record, owner)
    let verdict: Verdict | undefined
    await ended.reopen(async () => {
      verdict = await this.decide(record, owner, ended.accessMode)
      if (ended.accessMode === 'full') await Bun.sleep(lateDownloads.noticeMs)
    })
    if (verdict || ended.accessMode === 'full') return verdict
    return await this.remove(record, 'The file was not kept.')
  }

  private async decide(
    record: DownloadRecord,
    owner: Owner,
    /** Of the run it began in, when that is not the live one. */
    accessMode?: ChatAccessMode,
  ): Promise<Verdict | undefined> {
    const name = shownFilename(record.suggestedFilename)
    const run = this.deps.runOf(owner.id)
    if (run === undefined) return undefined
    if (run === 'outside') {
      if (!owner.guessed) void this.deps.tracker.release(record.guid)
      return {
        kept: true,
        message: `${quote(name)} may be harmful. Tell the user so, and that they should only open it if they trust where it came from.`,
      }
    }
    if ((accessMode ?? run.accessMode) === 'full') {
      if (!owner.guessed) void this.deps.tracker.release(record.guid)
      const told = run.tell(
        `**Be careful:** ${code(name)} may be harmful. Roo is downloading it because this chat has Full access. Only open it if you trust where it came from.`,
      )
      return {
        kept: true,
        message:
          told && run.attended
            ? `${quote(name)} may be harmful. Roo has told the user so in the chat.`
            : `${quote(name)} may be harmful. Say so in your final answer, and that the user should only open it if they trust where it came from.`,
      }
    }
    if (!run.attended) {
      return await this.remove(
        record,
        `${quote(name)} was not downloaded: it may be harmful, and nobody is there to say whether they want it. Do not try to get it another way; say so in your final answer.`,
      )
    }

    const answer = await this.ask(record, name, run)
    const ended = this.ended.get(owner.id)
    if (!answer && ended && !run.signal.aborted) {
      // The run ended by itself with the question open: ask again.
      return await this.decideLate(record, owner, ended)
    }
    if (answer?.kind === 'approval' && answer.approved) {
      void this.deps.tracker.release(record.guid)
      return {
        kept: true,
        message: `The user was told that ${quote(name)} may be harmful and still wants it.${note(answer)}`,
      }
    }
    return await this.remove(
      record,
      answer
        ? `${quote(name)} was not downloaded: it may be harmful and the user said no. Do not try to get it another way or ask again; continue without it, or say what you could not do.${note(answer)}`
        : `${quote(name)} was not downloaded: it may be harmful, and the question whether to keep it was closed without an answer. Continue without it.`,
    )
  }

  /** The user's answer; undefined when the question closed without one. */
  private ask(
    record: DownloadRecord,
    name: string,
    run: DownloadRun,
  ): Promise<AskUserResponse | undefined> {
    const site = siteOf(record.url)
    const key = JSON.stringify([run.runId, name, site])
    const earlier = this.answers.get(key)
    if (earlier) return earlier
    const answer = this.broker
      .ask(
        {
          conversationId: run.conversationId,
          kind: 'approval',
          question: `I think this file may be harmful: ${name}\n${site ? `It comes from ${site}. ` : ''}Do you still want to download it?`,
        },
        run.signal,
      )
      .answer.catch(() => undefined)
    this.answers.set(key, answer)
    void answer.then((given) => {
      // A question that was withdrawn has not been answered.
      if (!given) this.answers.delete(key)
    })
    for (const oldest of this.answers.keys()) {
      if (this.answers.size <= MAX_ANSWERS) break
      this.answers.delete(oldest)
    }
    return answer
  }

  private async remove(
    record: DownloadRecord,
    message: string,
  ): Promise<Verdict> {
    const removed = await this.deps.tracker.discard(record.guid)
    return {
      kept: false,
      message: removed
        ? message
        : `Roo could not remove ${quote(shownFilename(record.suggestedFilename))}, which may be harmful and which the user has not agreed to. Tell the user it may still be in their download folder and should not be opened.`,
    }
  }
}

/** `promise`, or `waiting` once the budget is spent; rejects on Stop. */
async function within<T>(
  promise: Promise<T>,
  { signal, budgetMs }: WaitOptions,
): Promise<T | 'waiting'> {
  signal?.throwIfAborted()
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<'waiting'>((resolve, reject) => {
        if (budgetMs !== undefined) {
          timer = setTimeout(() => resolve('waiting'), Math.max(0, budgetMs))
        }
        onAbort = () => reject(signal?.reason)
        signal?.addEventListener('abort', onAbort, { once: true })
      }),
    ])
  } finally {
    clearTimeout(timer)
    if (onAbort) signal?.removeEventListener('abort', onAbort)
  }
}

/** Where a file comes from, as shown to the user. */
function siteOf(url: string): string | undefined {
  try {
    // A file a page made itself has a blob: address naming the page's site.
    return new URL(url.replace(/^blob:/, '')).host || undefined
  } catch {
    return undefined
  }
}

function note(answer: AskUserResponse): string {
  return 'note' in answer && answer.note ? ` Their note: ${answer.note}` : ''
}

function quote(name: string): string {
  return JSON.stringify(name)
}

/** Markdown code, so nothing in a file name is read as formatting. */
function code(name: string): string {
  return `\`${name.replaceAll('`', "'")}\``
}
