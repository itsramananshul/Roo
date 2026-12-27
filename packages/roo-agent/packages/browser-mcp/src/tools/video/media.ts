import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import {
  mediaInfoExpression,
  type PlaybackState,
  readPlaybackStateExpression,
  restorePlaybackStateExpression,
  unlockMediaLoadExpression,
} from './page-scripts'

/**
 * Page-side lookups shared by the `video` actions: listing players, choosing
 * which one a call is about, and getting a held-back player to load.
 */

export type MediaSourceKind = 'url' | 'blob' | 'mse' | 'hls' | 'stream' | 'none'

export interface MediaItem {
  index: number
  tag: 'video' | 'audio'
  frameUrl?: string
  title: string
  src: string
  source: MediaSourceKind
  drm: boolean
  /** Seconds; 'live' for a stream without an end; null before metadata. */
  duration: number | 'live' | null
  currentTime: number
  paused: boolean
  ended: boolean
  muted: boolean
  playbackRate: number
  readyState: number
  networkState: number
  videoWidth: number
  videoHeight: number
  rect: { x: number; y: number; width: number; height: number }
  error?: string
  tracks: {
    kind: string
    label: string
    language: string
    mode: string
    cues: number | null
    src: string
    isDefault: boolean
  }[]
}

export interface EmbedItem {
  url: string
  host: string
  title: string
  width: number
  height: number
}

export interface PageMedia {
  url: string
  title: string
  lang: string
  visibility: string
  viewport: {
    width: number
    height: number
    scrollX: number
    scrollY: number
    dpr: number
  }
  media: MediaItem[]
  embeds: EmbedItem[]
}

/**
 * Runtime.evaluate returning a value. `userGesture` lets play() and an
 * AudioContext start in a tab the user has not clicked. The browser then
 * takes the page as clicked for good, and a video it kept from autoplaying
 * may start aloud: only for scripts that play something, never for reading.
 */
export async function evalPage<T>(
  session: ProtocolApi,
  expression: string,
  { userGesture = false }: { userGesture?: boolean } = {},
): Promise<T> {
  const result = await session.Runtime.evaluate({
    expression,
    returnByValue: true,
    awaitPromise: true,
    userGesture,
  })
  if (result.exceptionDetails) {
    const description =
      result.exceptionDetails.exception?.description ??
      result.exceptionDetails.text
    throw new Error(description.split('\n')[0] ?? description)
  }
  return result.result?.value as T
}

export function readPageMedia(session: ProtocolApi): Promise<PageMedia> {
  return evalPage<PageMedia>(session, mediaInfoExpression())
}

export function durationOf(item: MediaItem): number | null {
  return typeof item.duration === 'number' ? item.duration : null
}

/**
 * The element a call is about when no index is given: the biggest visible
 * video that has (or is loading) a source (a playing one among those in
 * view), else the first element.
 */
export function defaultMediaIndex(
  media: MediaItem[],
  viewport?: { width: number; height: number },
): number | undefined {
  if (media.length === 0) return undefined
  const area = (item: MediaItem) => item.rect.width * item.rect.height
  const visibleArea = (item: MediaItem) => {
    const { x, y, width, height } = item.rect
    if (width <= 0 || height <= 0) return 0
    if (!viewport) return width * height
    const right = Math.min(viewport.width, x + width)
    const bottom = Math.min(viewport.height, y + height)
    return (
      Math.max(0, right - Math.max(0, x)) * Math.max(0, bottom - Math.max(0, y))
    )
  }
  const playing = (item: MediaItem) => !item.paused && !item.ended
  const withSource = media.filter((item) => item.source !== 'none')
  const pool = withSource.length > 0 ? withSource : media
  const videos = pool.filter((item) => item.tag === 'video')
  const ranked = (videos.length > 0 ? videos : pool).slice().sort((a, b) => {
    const visibleA = visibleArea(a)
    const visibleB = visibleArea(b)
    const inView = Number(visibleB > 0) - Number(visibleA > 0)
    if (inView !== 0) return inView
    const isPlaying = Number(playing(b)) - Number(playing(a))
    if (isPlaying !== 0) return isPlaying
    return visibleB - visibleA || area(b) - area(a) || a.index - b.index
  })
  return ranked[0]?.index
}

export type Target =
  | { kind: 'media'; item: MediaItem }
  | { kind: 'embed'; embed: EmbedItem; index: number }

/**
 * Resolves `index` against the combined list `info` prints: media elements
 * first, then cross-origin embeds numbered after them.
 */
export function resolveTarget(
  page: PageMedia,
  index: number | undefined,
): Target | string {
  if (index === undefined) {
    const chosen = defaultMediaIndex(page.media, page.viewport)
    if (chosen !== undefined) {
      return { kind: 'media', item: page.media[chosen] as MediaItem }
    }
    const embed = page.embeds[0]
    if (embed) return { kind: 'embed', embed, index: page.media.length }
    return 'there is no video or audio on this page (no <video>/<audio> element in the page or its same-origin frames, and no video embed).'
  }
  const item = page.media[index]
  if (item) return { kind: 'media', item }
  const embed = page.embeds[index - page.media.length]
  if (embed) return { kind: 'embed', embed, index }
  const total = page.media.length + page.embeds.length
  return `there is no video ${index} on this page (it has ${total}; see video action="info").`
}

/**
 * Makes sure a background tab's player has loaded its metadata. Chromium
 * holds media loading in a tab that has never been visible; the tool runs
 * with the tab kept live (tab-guard keepTabLive), and if the player is still
 * held the page script releases it (see unlockMediaLoadExpression).
 */
export async function ensureMediaLoaded(
  session: ProtocolApi,
  item: MediaItem,
): Promise<{ item: MediaItem; note?: string }> {
  if (item.readyState > 0 || item.source === 'none') return { item }
  const unlocked = await evalPage<{ state: string; readyState?: number }>(
    session,
    unlockMediaLoadExpression(item.index),
  ).catch((error: unknown) => ({
    state: `error: ${error instanceof Error ? error.message : String(error)}`,
  }))
  const page = await readPageMedia(session)
  const fresh = page.media[item.index] ?? item
  if (fresh.readyState > 0) return { item: fresh }
  const note =
    unlocked.state === 'mse'
      ? 'This background tab has never been shown and its player streams through MediaSource, so the browser has not loaded it yet; it loads once the tab has been visible.'
      : `The player has not loaded its media yet (${unlocked.state}).`
  return { item: fresh, note }
}

export function readPlaybackState(
  session: ProtocolApi,
  index: number,
): Promise<PlaybackState> {
  return evalPage<PlaybackState>(session, readPlaybackStateExpression(index))
}

export async function restorePlaybackState(
  session: ProtocolApi,
  index: number,
  state: PlaybackState,
): Promise<{ resumed: boolean }> {
  return evalPage<{ resumed: boolean }>(
    session,
    restorePlaybackStateExpression(index, state),
    { userGesture: !state.paused },
  )
}
