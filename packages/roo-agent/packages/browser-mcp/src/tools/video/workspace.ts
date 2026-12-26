import type { BrowserSession } from '@roo/browser-core/core/session'
import { tabOwnershipOf } from '@roo/browser-core/core/tab-ownership'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { abortableDelay, type ToolContext, throwIfAborted } from '../framework'
import { answerDialogsOnOwnTab } from '../page-ui-notes'
import { checkTabDrive, keepTabLive } from '../tab-guard'
import {
  defaultMediaIndex,
  ensureMediaLoaded,
  evalPage,
  type MediaItem,
  readPageMedia,
} from './media'
import { MUTE_MEDIA_SCRIPT } from './page-scripts'

/**
 * Where the `video` tool may seek, play and record a player.
 *
 * Reading (listing players, captions, fetching a media file) happens in the
 * tab the agent was pointed at. Driving the player is different: seeking or
 * playing a video the user is watching would move their player in front of
 * them. So when the tab is the one shown in its window, or is not the
 * agent's own tab, the tool opens the same URL in a new background tab the
 * run owns (claimed like any tab the run opens), mutes every player in it
 * before the page's scripts run, works there, and closes it. An agent's own
 * background tab is driven in place, as before; nobody sees it.
 *
 * A copy can fail to show the same video: a page reached by a form POST, a
 * player that needs a click or a sign-in step. Then the tool falls back to the
 * original tab, only if this caller may drive it (its own tab, or one the
 * user handed over), restores the player afterwards, and says so in a note.
 */

export const WORKSPACE_LIMITS = {
  /** How long a copy may take to load and show its player. */
  COPY_LOAD_MS: 20_000,
  POLL_MS: 250,
} as const

export type TabRelation = 'own' | 'user' | 'other' | 'unchecked'

/** Who the tab belongs to, from this caller's point of view (no claims made). */
export function tabRelation(
  session: BrowserSession,
  ctx: Pick<ToolContext, 'caller'>,
  pageId: number,
): TabRelation {
  const caller = ctx.caller
  if (!caller) return 'unchecked'
  const pages = session.pages as Partial<BrowserSession['pages']> | undefined
  const tabId = pages?.getInfo?.(pageId)?.tabId
  if (typeof tabId !== 'number') return 'unchecked'
  const ownership = tabOwnershipOf(session)
  const claim = ownership.get(tabId)
  if (claim && !claim.mark && claim.ownerId === caller.id) return 'own'
  if (ownership.heldByOther(tabId, caller)) return 'other'
  return 'user'
}

/**
 * Copy when the user can see the tab or it is not the caller's to drive;
 * in place for the caller's own background tab (or when there is no caller
 * identity and the tab is in the background).
 */
export function chooseWorkplace(input: {
  shown: boolean
  relation: TabRelation
}): 'copy' | 'in-place' {
  if (input.shown) return 'copy'
  return input.relation === 'own' || input.relation === 'unchecked'
    ? 'in-place'
    : 'copy'
}

/**
 * The element in the copy that is the one the agent asked about: same file
 * URL first, then the same position when the page has the same players, then
 * the copy's main player.
 */
export function matchMediaItem(
  original: MediaItem,
  copy: MediaItem[],
): MediaItem | undefined {
  if (original.source === 'url' && original.src) {
    const same = copy.find((item) => item.src === original.src)
    if (same) return same
  }
  const sameSlot = copy[original.index]
  if (sameSlot && sameSlot.tag === original.tag) return sameSlot
  const main = defaultMediaIndex(copy)
  return main === undefined ? undefined : copy[main]
}

export interface DriveTarget {
  session: ProtocolApi
  item: MediaItem
  /** 'copy': the run's hidden copy of the page; 'in-place': the tab itself. */
  where: 'copy' | 'in-place'
  pageId: number
}

async function isShown(
  session: BrowserSession,
  pageId: number,
): Promise<boolean> {
  const pages = session.pages as Partial<BrowserSession['pages']>
  try {
    await pages.list?.()
  } catch {
    // A registry without listing (a test double) keeps what it has.
  }
  return pages.getInfo?.(pageId)?.isActive === true
}

/**
 * Opens `url` in a new background tab the run owns with every player muted
 * before the page's own scripts run. The caller closes it.
 */
export async function openMutedTab(
  ctx: ToolContext,
  url: string,
): Promise<{ pageId: number; session: ProtocolApi; release: () => void }> {
  const pageId = await ctx.session.pages.newPage('about:blank', {
    background: true,
    ...(ctx.defaultWindowId !== undefined && { windowId: ctx.defaultWindowId }),
    ...(ctx.defaultTabGroupId !== undefined && {
      tabGroupId: ctx.defaultTabGroupId,
    }),
  })
  // Nobody sees this tab: a dialog in it would freeze every read with nobody
  // to answer it.
  const release = answerDialogsOnOwnTab(ctx.session, pageId)
  try {
    const { session } = await ctx.session.pages.getSession(pageId)
    await keepTabLive(ctx.session, pageId)
    await session.Page.setDownloadBehavior({ behavior: 'deny' }).catch(() => {})
    await session.Page.addScriptToEvaluateOnNewDocument({
      source: MUTE_MEDIA_SCRIPT,
    })
    // An embedded player from another site is not reached by the line above.
    await ctx.session.runFirstInCrossOriginFrames(pageId, MUTE_MEDIA_SCRIPT)
    const navigation = await session.Page.navigate({ url })
    if (navigation.errorText) {
      throw new Error(`the page did not open again (${navigation.errorText})`)
    }
    const deadline = Date.now() + WORKSPACE_LIMITS.COPY_LOAD_MS
    while (Date.now() < deadline) {
      const state = await evalPage<string>(
        session,
        'document.readyState',
      ).catch(() => 'loading')
      if (state !== 'loading') break
      await abortableDelay(WORKSPACE_LIMITS.POLL_MS, ctx.signal)
    }
    return { pageId, session, release }
  } catch (error) {
    release()
    await ctx.session.pages.close(pageId).catch(() => {})
    throw error
  }
}

/** Waits for the copy to list a player matching `original`. */
async function findInCopy(
  ctx: ToolContext,
  session: ProtocolApi,
  original: MediaItem,
): Promise<MediaItem | undefined> {
  const deadline = Date.now() + WORKSPACE_LIMITS.COPY_LOAD_MS
  for (;;) {
    throwIfAborted(ctx.signal)
    const page = await readPageMedia(session).catch(() => undefined)
    const match = page ? matchMediaItem(original, page.media) : undefined
    if (match && (match.source !== 'none' || Date.now() > deadline)) {
      return match
    }
    if (Date.now() > deadline) return undefined
    await abortableDelay(WORKSPACE_LIMITS.POLL_MS * 2, ctx.signal)
  }
}

/**
 * Hands out the session and element a call may drive, opening the hidden
 * copy on first use, and closes the copy at the end of the call.
 */
export class VideoWorkspace {
  readonly notes: string[] = []
  private target: Promise<DriveTarget> | undefined
  private copyPageId: number | undefined
  private releaseCopy: () => void = () => {}

  constructor(
    private readonly ctx: ToolContext,
    private readonly pageId: number,
    private readonly pageUrl: string,
    private readonly readSession: ProtocolApi,
    private readonly item: MediaItem,
  ) {}

  /** The player to seek, play or record, and where it is. */
  drive(): Promise<DriveTarget> {
    this.target ??= this.open()
    return this.target
  }

  private async open(): Promise<DriveTarget> {
    const shown = await isShown(this.ctx.session, this.pageId)
    const relation = tabRelation(this.ctx.session, this.ctx, this.pageId)
    const inPlace: DriveTarget = {
      session: this.readSession,
      item: this.item,
      where: 'in-place',
      pageId: this.pageId,
    }
    if (chooseWorkplace({ shown, relation }) === 'in-place') return inPlace

    let failure: string
    if (!/^(https?|file):/i.test(this.pageUrl)) {
      failure = `the page's address (${this.pageUrl.slice(0, 60)}) cannot be opened again`
    } else {
      try {
        const copy = await openMutedTab(this.ctx, this.pageUrl)
        this.copyPageId = copy.pageId
        this.releaseCopy = copy.release
        const found = await findInCopy(this.ctx, copy.session, this.item)
        if (found) {
          const loaded = await ensureMediaLoaded(copy.session, found)
          if (loaded.item.readyState > 0 || loaded.item.source === 'none') {
            return {
              session: copy.session,
              item: loaded.item,
              where: 'copy',
              pageId: copy.pageId,
            }
          }
          failure = `the player in the copy did not load (${loaded.note ?? 'no media data'})`
        } else {
          failure =
            'the page did not show the same player when opened again (it may need a form submission, a click or a sign-in step)'
        }
      } catch (error) {
        if (this.ctx.signal?.aborted) throw error
        failure = error instanceof Error ? error.message : String(error)
      }
      await this.close()
    }

    // Fall back to the tab itself, only if this caller may drive it.
    if (this.ctx.caller && relation !== 'own') {
      const refusal = await checkTabDrive(
        this.ctx.session,
        this.ctx.caller,
        this.pageId,
      )
      if (refusal) {
        throw new Error(
          `could not work on a hidden copy of the page (${failure}), and ${refusal.charAt(0).toLowerCase()}${refusal.slice(1)}`,
        )
      }
    }
    await keepTabLive(this.ctx.session, this.pageId)
    this.notes.push(
      `Worked in the original tab because a hidden copy could not be used (${failure}). The player was moved during the call and put back afterwards${shown ? '; the user may have seen it move' : ''}.`,
    )
    return inPlace
  }

  /** Where the last drive() happened, for the result text. */
  async describe(): Promise<string | undefined> {
    if (!this.target) return undefined
    const target = await this.target.catch(() => undefined)
    if (target?.where === 'copy') {
      return "Worked in a hidden, muted copy of the page (the user's player was not touched)."
    }
    return undefined
  }

  async close(): Promise<void> {
    const pageId = this.copyPageId
    this.copyPageId = undefined
    this.releaseCopy()
    if (pageId !== undefined) {
      await this.ctx.session.pages.close(pageId).catch(() => {})
    }
  }
}
