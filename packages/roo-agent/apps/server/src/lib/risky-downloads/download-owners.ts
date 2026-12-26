/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { BrowserSession } from '@roo/browser-core/core/session'
import {
  type TabClaim,
  tabOwnershipOf,
} from '@roo/browser-core/core/tab-ownership'
import {
  type DownloadRecord,
  type DownloadTracker,
  tabsBehind,
} from '@roo/browser-mcp/tools/downloads-tracker'
import { pageUiOf } from '@roo/browser-mcp/tools/page-ui-notes'
import type { ChatAccessMode } from '@roo/shared/schemas/agent'

/** A run that has ended, and how to say or ask something in its chat. */
export interface EndedRun {
  accessMode: ChatAccessMode
  startedAt: number
  /**
   * Runs `work` as a run of the same conversation, without any model. False
   * when that is not possible, for example because the chat was deleted.
   */
  reopen(work: () => Promise<void>): Promise<boolean>
}

/** The agent a download belongs to. */
export interface DownloadOwner {
  id: string
  /** Set when its run had ended before the download began. */
  ended?: EndedRun
}

interface WatchedTab {
  /** Whether the user has done something there since. */
  used: boolean
  stop?: () => void
}

interface WatchedRun extends EndedRun {
  ownerId: string
  tabs: Map<number, WatchedTab>
  timer: ReturnType<typeof setTimeout>
}

/** An address an agent sent a frame to, which the browser then downloaded. */
interface SentDownload {
  ownerId: string
  frameId: string
  /** Tracker cursor from before the frame was sent there. */
  since: number
  /** The one download it stands for, once that is known. */
  guid?: string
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

/** Tabs opened by scripts that are remembered; older ones are long closed. */
const MAX_OPENED = 200

/** The download of a sent frame is announced with the answer or just after. */
const SENT_EXPIRES_MS = 5_000

/**
 * A tab can start its download before the agent's claim on it is recorded
 * (opening a tab straight on a file), so an unclaimed tab is looked at again.
 */
const OWNER_RETRY_MS = [0, 200, 600]

/**
 * Tells whose download one is. It is an agent's only when something proves
 * it, and the user's in every other case. Proof is one of these:
 *
 *   - it came from a tab the agent opened or worked in during this run, a
 *     frame in it, or a tab that one opened;
 *   - the agent sent that very frame to the file;
 *   - it came from such a tab just after the run, and the user has not
 *     touched the tab since.
 *
 * That an agent was busy at the time proves nothing.
 */
export class DownloadOwners {
  /** Runs that have just ended, by owner (see watchAfter). */
  private readonly ended = new Map<string, WatchedRun>()
  /** Who opened a target, for one that is gone before it is a known tab. */
  private readonly opened = new Map<string, string>()
  private readonly sent = new Set<SentDownload>()

  constructor(
    private readonly deps: {
      session: BrowserSession
      tracker: DownloadTracker
      /** When the owner's live run began; undefined when it has none. */
      liveSince(ownerId: string): number | undefined
    },
  ) {}

  /** A script of `ownerId` opened `targetId` itself. */
  noteOpened(ownerId: string, targetId: string): void {
    this.opened.set(targetId, ownerId)
    for (const oldest of this.opened.keys()) {
      if (this.opened.size <= MAX_OPENED) break
      this.opened.delete(oldest)
    }
  }

  /**
   * Call before `ownerId` sends a frame to an address, and the returned
   * function once the browser answers that the address was a download.
   */
  noteSending(ownerId: string): (frameId: string) => void {
    const since = this.deps.tracker.cursor()
    return (frameId) => {
      const sent = { ownerId, frameId, since }
      this.sent.add(sent)
      setTimeout(() => this.sent.delete(sent), SENT_EXPIRES_MS).unref()
    }
  }

  /** The agent `record` belongs to; undefined for the user's own. */
  async of(record: DownloadRecord): Promise<DownloadOwner | undefined> {
    for (const wait of OWNER_RETRY_MS) {
      if (wait) await Bun.sleep(wait)
      const id = this.senderOf(record) ?? this.openerOf(record)
      if (id && this.deps.liveSince(id) !== undefined) return { id }
      const { session, tracker } = this.deps
      const found = await this.ofTabs(
        await tabsBehind(session, tracker, record),
      )
      if (found !== 'unknown') return found === 'user' ? undefined : found
    }
    return undefined
  }

  endedRun(ownerId: string): EndedRun | undefined {
    return this.ended.get(ownerId)
  }

  private senderOf(record: DownloadRecord): string | undefined {
    const known = [...this.sent].find((sent) => sent.guid === record.guid)
    if (known) return known.ownerId
    const taken = new Set([...this.sent].map((sent) => sent.guid))
    for (const sent of this.sent) {
      if (sent.guid || sent.frameId !== record.frameId) continue
      const candidates = this.deps.tracker
        .since(sent.since)
        .filter(({ guid, frameId }) => {
          return frameId === sent.frameId && !taken.has(guid)
        })
      // With two from that frame, nothing says which one the agent asked for.
      if (candidates.length !== 1 || candidates[0] !== record) continue
      sent.guid = record.guid
      return sent.ownerId
    }
    return undefined
  }

  private openerOf(record: DownloadRecord): string | undefined {
    return record.frameId ? this.opened.get(record.frameId) : undefined
  }

  /** `tabs` starts with the tab itself, then the one that opened it. */
  private async ofTabs(
    tabs: readonly number[],
  ): Promise<DownloadOwner | 'user' | 'unknown'> {
    const ownership = tabOwnershipOf(this.deps.session)
    for (const tabId of tabs) {
      const claim = ownership.get(tabId)
      if (claim && this.isWorkedIn(claim)) return { id: claim.ownerId }
      for (const run of this.ended.values()) {
        const tab = run.tabs.get(tabId)
        if (!tab) continue
        await Bun.sleep(lateDownloads.settleMs)
        return tab.used ? 'user' : { id: run.ownerId, ended: run }
      }
      if (claim) return 'user'
    }
    return 'unknown'
  }

  /**
   * A chat keeps its tabs from one run to the next, and the user may have
   * used them in between, so only what this run has worked in counts.
   */
  private isWorkedIn(claim: TabClaim): boolean {
    const since = this.deps.liveSince(claim.ownerId)
    return !claim.mark && since !== undefined && claim.lastUsedAt >= since
  }

  /**
   * Keeps looking after the tabs of a run that has ended, for a short while:
   * a page can start the download the agent clicked on seconds later. A tab
   * is the user's from the moment they do anything in it.
   */
  async watchAfter(ownerId: string, run: EndedRun): Promise<void> {
    const earlier = this.ended.get(ownerId)
    clearTimeout(earlier?.timer)
    const watched: WatchedRun = {
      ...run,
      ownerId,
      // Tabs of the run before this one may still have a download coming.
      tabs: earlier?.tabs ?? new Map(),
      timer: setTimeout(() => {
        if (this.ended.get(ownerId) === watched) this.ended.delete(ownerId)
        for (const tab of watched.tabs.values()) tab.stop?.()
      }, lateDownloads.watchMs),
    }
    watched.timer.unref()
    this.ended.set(ownerId, watched)
    const pages = await this.pagesOf(ownerId, run.startedAt)
    await Promise.all(
      pages.map(async ({ pageId, tabId }) => {
        watched.tabs.get(tabId)?.stop?.()
        // Counted from the first moment, before the watch itself is ready.
        const tab: WatchedTab = { used: false }
        watched.tabs.set(tabId, tab)
        const use = () => {
          tab.used = true
        }
        tab.stop = await this.deps.session
          .watchUserInput(pageId, use)
          .catch(() => undefined)
        // Without the watch, a download of the user could be taken for the
        // agent's.
        if (!tab.stop) use()
        // It ended, or began anew, while the watch was being set up.
        else if (this.ended.get(ownerId)?.tabs.get(tabId) !== tab) tab.stop()
      }),
    )
  }

  /** The pages a run has worked in, and those that they have opened. */
  private async pagesOf(
    ownerId: string,
    since: number,
  ): Promise<Array<{ pageId: number; tabId: number }>> {
    const { session } = this.deps
    const ownership = tabOwnershipOf(session)
    const listed = await session.pages.list().catch(() => [])
    const pages = new Map<number, { pageId: number; tabId: number }>()
    for (const { pageId } of listed) {
      const info = session.pages.getInfo(pageId)
      const claim = info && ownership.get(info.tabId)
      if (claim?.ownerId === ownerId && info && claim.lastUsedAt >= since) {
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
}
