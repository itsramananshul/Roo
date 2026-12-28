/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Turns "the user finished loading a page" into an indexed page.
 *
 *   extension tabs.onUpdated(status=complete, not incognito)
 *     -> POST /browsing-memory/capture {tabId, url, title}
 *     -> BrowsingMemoryCapturer.submit   (settings + URL rules, answers at once)
 *     -> settle delay per tab            (a newer load of the tab supersedes it)
 *     -> one capture at a time           (TabReader probe + markdown via CDP)
 *     -> BrowsingMemoryStore.upsertPage
 *
 * The extension is the trigger because only the tabs API reliably reports
 * load completion and the incognito flag for every tab; the server never
 * attaches to tabs it was not asked about. The HTTP call returns before any
 * page work, and the read runs after the page settled, so page loads are not
 * slowed. Captures are serialised so a burst of tabs never runs a dozen DOM
 * walks at once.
 */

import { logger } from '../logger'
import type { BrowsingMemoryStore } from './browsing-store'
import { type CaptureSkipReason, checkUrlEligibility } from './exclusions'
import type { TabReader } from './page-reader'

/** Lets client-side rendering settle after the load event before reading. */
const DEFAULT_SETTLE_MS = 2_000
/** A reload or revisit within this window only bumps the visit time. */
const DEFAULT_REFRESH_WINDOW_MS = 10 * 60_000
/** Retention purge cadence; searches also filter by the cutoff. */
const PURGE_INTERVAL_MS = 60 * 60_000
/** Bound on the in-memory recent-capture map. */
const MAX_RECENT = 500

export interface CaptureRequest {
  tabId: number
  url: string
  title?: string
}

export type CaptureDecision =
  | { status: 'queued' }
  | { status: 'refreshed' }
  | { status: 'skipped'; reason: CaptureSkipReason }

export type CaptureOutcome =
  | { status: 'indexed'; url: string }
  | { status: 'superseded' }
  | { status: 'skipped'; reason: CaptureSkipReason }
  | { status: 'failed'; error: string }

export interface BrowsingMemoryCapturerDeps {
  store: BrowsingMemoryStore
  /** Null when the server has no browser to read from. */
  reader: TabReader | null
  settleMs?: number
  refreshWindowMs?: number
  now?: () => number
  /** Injectable for tests so they need not sleep. */
  wait?: (ms: number) => Promise<void>
  /** Called after each capture attempt; tests await outcomes through it. */
  onOutcome?: (request: CaptureRequest, outcome: CaptureOutcome) => void
  /** True when an agent opened the tab: it is not a page the user visited. */
  isAgentOpened?: (tabId: number) => boolean
}

export class BrowsingMemoryCapturer {
  /** The newest request per tab; an older one finds itself replaced and stops. */
  private readonly latestByTab = new Map<number, CaptureRequest>()
  private readonly recentlyCaptured = new Map<string, number>()
  private chain: Promise<unknown> = Promise.resolve()
  private lastPurgeAt = 0
  /** Counts reset() calls, so a read that spans one is thrown away. */
  private resets = 0

  constructor(private readonly deps: BrowsingMemoryCapturerDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  /**
   * Applies the cheap rules and, when the page qualifies, schedules the read.
   * Resolves before any page work so the extension's request returns at once.
   */
  async submit(request: CaptureRequest): Promise<CaptureDecision> {
    const settings = await this.deps.store.getSettings()
    await this.maybePurge()
    if (!settings.enabled) return { status: 'skipped', reason: 'disabled' }
    if (this.deps.isAgentOpened?.(request.tabId)) {
      return { status: 'skipped', reason: 'agent-opened' }
    }
    const eligibility = checkUrlEligibility(request.url, settings)
    if (!eligibility.ok) {
      return { status: 'skipped', reason: eligibility.reason }
    }
    if (!this.deps.reader) {
      return { status: 'skipped', reason: 'tab-unavailable' }
    }

    const now = this.now()
    const capturedAt = this.recentlyCaptured.get(eligibility.url)
    const refreshWindow = this.deps.refreshWindowMs ?? DEFAULT_REFRESH_WINDOW_MS
    if (capturedAt !== undefined && now - capturedAt < refreshWindow) {
      // False when the user deleted the page since: read it like a new one.
      if (await this.deps.store.touchVisit(eligibility.url, now)) {
        return { status: 'refreshed' }
      }
      this.recentlyCaptured.delete(eligibility.url)
    }

    const normalized: CaptureRequest = { ...request, url: eligibility.url }
    this.latestByTab.set(request.tabId, normalized)
    void this.schedule(normalized)
    return { status: 'queued' }
  }

  /**
   * Forgets in-memory state when the user deletes everything, including the
   * pages still queued or being read: those were visited before the delete.
   */
  reset(): void {
    this.recentlyCaptured.clear()
    this.latestByTab.clear()
    this.resets++
  }

  private async schedule(request: CaptureRequest): Promise<void> {
    const wait =
      this.deps.wait ??
      ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
    await wait(this.deps.settleMs ?? DEFAULT_SETTLE_MS)
    if (this.latestByTab.get(request.tabId) !== request) {
      this.report(request, { status: 'superseded' })
      return
    }
    const run = this.chain.then(() => this.capture(request))
    this.chain = run.catch(() => undefined)
    const outcome = await run.catch(
      (error): CaptureOutcome => ({
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
      }),
    )
    if (this.latestByTab.get(request.tabId) === request) {
      this.latestByTab.delete(request.tabId)
    }
    this.report(request, outcome)
  }

  private async capture(request: CaptureRequest): Promise<CaptureOutcome> {
    if (this.latestByTab.get(request.tabId) !== request) {
      return { status: 'superseded' }
    }
    // Settings may have changed during the settle delay (turned off, site
    // paused); re-check before touching the page.
    const settings = await this.deps.store.getSettings()
    if (!settings.enabled) return { status: 'skipped', reason: 'disabled' }
    const eligibility = checkUrlEligibility(request.url, settings)
    if (!eligibility.ok) {
      return { status: 'skipped', reason: eligibility.reason }
    }
    const reader = this.deps.reader
    if (!reader) return { status: 'skipped', reason: 'tab-unavailable' }

    const resetsBefore = this.resets
    const result = await reader.read(request.tabId, request.url)
    if (result.kind === 'unavailable') {
      return { status: 'skipped', reason: 'tab-unavailable' }
    }
    if (result.kind === 'navigated-away') {
      return { status: 'skipped', reason: 'navigated-away' }
    }
    if (result.kind === 'sensitive') {
      // A page that now asks for a password or card must not stay indexed
      // from an earlier, harmless visit either.
      await this.deps.store.deleteUrl(request.url)
      return { status: 'skipped', reason: result.reason }
    }
    // Reading can take seconds; turning memory off, pausing or excluding the
    // site meanwhile must win over a page that is not stored yet.
    const latest = await this.deps.store.getSettings()
    if (!latest.enabled) return { status: 'skipped', reason: 'disabled' }
    const stillEligible = checkUrlEligibility(request.url, latest)
    if (!stillEligible.ok) {
      return { status: 'skipped', reason: stillEligible.reason }
    }
    if (this.resets !== resetsBefore) return { status: 'superseded' }
    const content = result.markdown.trim()
    if (!content) return { status: 'skipped', reason: 'empty' }

    const visitedAt = this.now()
    await this.deps.store.upsertPage({
      url: eligibility.url,
      host: eligibility.host,
      title: result.title || request.title || '',
      content,
      visitedAt,
    })
    this.rememberCapture(eligibility.url, visitedAt)
    return { status: 'indexed', url: eligibility.url }
  }

  private rememberCapture(url: string, at: number): void {
    this.recentlyCaptured.delete(url)
    this.recentlyCaptured.set(url, at)
    if (this.recentlyCaptured.size > MAX_RECENT) {
      const oldest = this.recentlyCaptured.keys().next().value
      if (oldest !== undefined) this.recentlyCaptured.delete(oldest)
    }
  }

  private async maybePurge(): Promise<void> {
    const now = this.now()
    if (now - this.lastPurgeAt < PURGE_INTERVAL_MS) return
    this.lastPurgeAt = now
    try {
      const purged = await this.deps.store.purgeExpired(now)
      if (purged > 0) logger.debug('Purged expired browsing memory', { purged })
    } catch (error) {
      logger.warn('Browsing memory purge failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private report(request: CaptureRequest, outcome: CaptureOutcome): void {
    if (outcome.status === 'failed') {
      // URLs are the user's browsing; log only the outcome.
      logger.debug('Browsing memory capture failed', { error: outcome.error })
    }
    this.deps.onOutcome?.(request, outcome)
  }
}
