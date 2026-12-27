import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { z } from 'zod/v4'
import type { CallBudget } from '../call-budget'
import type { ToolContext } from '../framework'
import { writeTempToolOutputFile } from '../output-file'
import { wrapUntrusted } from '../trust-boundary'
import { MemoCache, videoKey } from './cache'
import { clipLines, clock, type TranscriptLine } from './captions'
import {
  durationOf,
  type MediaItem,
  type PageMedia,
  type Target,
} from './media'
import { transcriptTranslator } from './native'
import type { SlidesOutcome } from './slides'
import {
  embedTranscript,
  mediaTranscript,
  type TranscriptOutcome,
} from './transcript'
import type { VideoWorkspace } from './workspace'

/**
 * What every `video` action gets: the arguments, the page and player the call
 * is about, the workspace that decides where the player may be driven, and the
 * cached transcript and slide scan of the video.
 */

export const VIDEO_ACTIONS = [
  'info',
  'transcript',
  'frames',
  'watch',
  'text',
  'slides',
  'chapters',
  'moment',
  'find',
  'clip',
  'gif',
  'audio',
] as const

export type VideoAction = (typeof VIDEO_ACTIONS)[number]

export interface VideoArgs {
  action: VideoAction
  page: number
  index?: number
  from?: number
  to?: number
  source: 'auto' | 'captions' | 'audio'
  language?: string
  speed: number
  count?: number
  interval?: number
  at?: number[]
  changesOnly?: boolean
  maxChars: number
  words?: boolean
  translate?: string
  time?: number | string
  window?: number
  query?: string | string[]
  searchIn?: 'both' | 'speech' | 'screen'
  format?: 'pdf' | 'pptx' | 'both' | 'none' | 'wav' | 'm4a'
  fps?: number
  width?: number
}

export interface VideoCall {
  ctx: ToolContext
  /** The tab the agent named: read here, never driven unless it may be. */
  session: ProtocolApi
  page: PageMedia
  target: Target
  args: VideoArgs
  notes: string[]
  budget: CallBudget
  /** For media targets: where the player may be seeked and played. */
  workspace?: VideoWorkspace
}

export function targetLabel(target: Target): string {
  if (target.kind === 'embed')
    return `embed ${target.index} (${target.embed.url})`
  const { item } = target
  const length =
    item.duration === 'live'
      ? 'live'
      : item.duration === null
        ? 'length unknown (not loaded)'
        : clock(item.duration)
  return `video ${item.index}${item.title ? ` "${item.title}"` : ''}, ${length}`
}

/** The media element a call needs, or an error for an embed. */
export function mediaOf(call: VideoCall, what: string): MediaItem {
  if (call.target.kind === 'embed') {
    throw new Error(
      `video ${call.target.index} is a cross-origin ${call.target.embed.host} player, which this page cannot reach, so ${what} is not possible here. Open ${call.target.embed.url} in a tab (tabs action="new") and run video there.`,
    )
  }
  return call.target.item
}

/** The player to drive for this call (a hidden copy when the user could see it). */
export async function drivePlayer(
  call: VideoCall,
): Promise<{ session: ProtocolApi; item: MediaItem }> {
  if (!call.workspace) {
    return { session: call.session, item: mediaOf(call, 'this') }
  }
  const target = await call.workspace.drive()
  return { session: target.session, item: target.item }
}

/** Inline text up to `maxChars` on a line boundary; the rest goes to a file. */
export async function spill(
  text: string,
  origin: string,
  maxChars: number,
  toolName = 'video',
): Promise<{ inline: string; path?: string }> {
  if (text.length <= maxChars) return { inline: text }
  const path = await writeTempToolOutputFile({
    toolName,
    extension: 'txt',
    content: wrapUntrusted(text, origin),
  })
  const cut = text.lastIndexOf('\n', maxChars)
  return { inline: text.slice(0, cut > 0 ? cut : maxChars), path }
}

/** The earlier of the positions scans stopped at, so neither range is skipped. */
export function earliestNext(
  ...positions: (number | undefined)[]
): number | undefined {
  const stopped = positions.filter(
    (position): position is number => position !== undefined,
  )
  return stopped.length > 0 ? Math.min(...stopped) : undefined
}

export function continueHint(
  call: VideoCall,
  action: string,
  next: number | undefined,
): string | undefined {
  if (next === undefined) return undefined
  const index =
    call.target.kind === 'media' ? call.target.item.index : call.target.index
  return `Stopped at ${clock(next)} to stay within this call's limits. Continue with video action="${action}" page=${call.args.page} index=${index} from=${Math.floor(next)}.`
}

interface CachedTranscript {
  outcome: TranscriptOutcome
  from: number
  /** null: to the end. */
  to: number | null
  words: boolean
}

const transcripts = new MemoCache<CachedTranscript[]>()
export const slideScans = new MemoCache<
  SlidesOutcome & { from: number; to: number }
>()

/** Forget cached transcripts and scans (tests). */
export function clearVideoCaches(): void {
  transcripts.clear()
  slideScans.clear()
}

function keyOf(call: VideoCall, item: MediaItem, extra: string): string {
  return `${videoKey({ pageUrl: call.page.url, src: item.src, duration: item.duration })}\u0000${extra}`
}

/**
 * The transcript of [from, to) of the call's video: from the cache when an
 * earlier complete transcript covers the range, else captions first, then
 * on-device speech (recording a stream in the workspace's player).
 */
export async function transcriptFor(
  call: VideoCall,
  range: { from?: number; to?: number; words?: boolean } = {},
): Promise<TranscriptOutcome> {
  const { args } = call
  const options = {
    from: range.from,
    to: range.to,
    source: args.source,
    language: args.language,
    speed: args.speed,
    words: range.words ?? args.words ?? false,
  }
  if (call.target.kind === 'embed') {
    return embedTranscript(call.ctx, call.target.embed, options)
  }
  const item = call.target.item
  const key = keyOf(call, item, `${args.source}\u0000${args.language ?? ''}`)
  const from = range.from ?? 0
  const to = range.to ?? null
  const duration = durationOf(item)
  const covers = (entry: CachedTranscript) => {
    const entryEnd = entry.to ?? duration ?? Number.POSITIVE_INFINITY
    const wantEnd = to ?? duration ?? Number.POSITIVE_INFINITY
    return (
      entry.from <= from &&
      entryEnd >= wantEnd &&
      (entry.words || !options.words || entry.outcome.kind !== 'speech')
    )
  }
  // A live stream keeps moving, so a transcript of it is never reused; a
  // length that is not known yet may be a live stream, so do not cache it.
  const live = item.duration === 'live' || duration === null
  const hit = live ? undefined : transcripts.get(key)?.find(covers)
  if (hit) {
    return {
      ...hit.outcome,
      lines: clipLines(hit.outcome.lines, from, to),
      notes: [
        ...hit.outcome.notes,
        'Reused the transcript made earlier in this session.',
      ],
    }
  }
  const outcome = await mediaTranscript({
    ctx: call.ctx,
    session: call.session,
    pageUrl: call.page.url,
    item,
    options,
    budget: call.budget,
    drive: () => drivePlayer(call),
  })
  if (!live && outcome.next === undefined && !outcome.partial) {
    const list = transcripts.get(key) ?? []
    list.push({ outcome, from, to, words: options.words })
    transcripts.set(key, list.slice(-4))
  }
  return outcome
}

/** Lines of a transcript ready to show: captions merged a little, speech as is. */
export function displayLines(
  outcome: TranscriptOutcome,
  merge: (lines: TranscriptLine[]) => TranscriptLine[],
): TranscriptLine[] {
  return outcome.kind === 'speech' ? outcome.lines : merge(outcome.lines)
}

const LANGUAGE_TAG = /^[A-Za-z]{2,3}([-_][A-Za-z0-9]{2,8})*$/

/** Language names an agent may write instead of a tag. */
const LANGUAGE_NAMES: Record<string, string> = {
  english: 'en',
  spanish: 'es',
  french: 'fr',
  german: 'de',
  italian: 'it',
  portuguese: 'pt',
  japanese: 'ja',
  korean: 'ko',
  chinese: 'zh-Hans',
  russian: 'ru',
  arabic: 'ar',
  hindi: 'hi',
  dutch: 'nl',
  polish: 'pl',
  turkish: 'tr',
}

/** Shared schema for `translate`: true (English), a tag or a language name. */
export const translateSchema = z
  .union([z.boolean(), z.string().trim().max(40)])
  .optional()

/**
 * The language `translate` asks for: English for true or an empty value,
 * else the tag (or a common language name). Undefined: no translation.
 */
export function translateTarget(value: unknown): string | undefined {
  if (value === undefined || value === false) return undefined
  if (value === true) return 'en'
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (!text || /^(true|yes)$/i.test(text)) return 'en'
  const named = LANGUAGE_NAMES[text.toLowerCase()]
  if (named) return named
  if (!LANGUAGE_TAG.test(text)) {
    throw new Error(
      `translate must be true (English) or a language such as "en" or "es", not "${text.slice(0, 40)}".`,
    )
  }
  return text
}

/**
 * Translates lines on this device when Apple's Translation has the language
 * pair installed. Otherwise the lines stay as they are and the note tells the
 * agent to translate them itself (no cloud service is called).
 */
export async function translateLines(
  lines: TranscriptLine[],
  to: string,
  from: string | undefined,
  signal?: AbortSignal,
): Promise<{ lines: TranscriptLine[]; note: string; translated: boolean }> {
  const translator = transcriptTranslator()
  const fallback = (why: string) => ({
    lines,
    translated: false,
    note: `Not translated: ${why} The transcript is in its original language; translate it yourself into ${to}.`,
  })
  if (lines.length === 0) {
    return { lines, translated: false, note: 'Nothing to translate.' }
  }
  if (!translator) {
    return fallback('on-device translation is not available here.')
  }
  try {
    const result = await translator({
      texts: lines.map((line) => line.text),
      to,
      ...(from && { from }),
      signal,
    })
    if (result.unchanged) {
      return {
        lines,
        translated: false,
        note: `The transcript is already in ${result.target}; nothing to translate.`,
      }
    }
    return {
      translated: true,
      lines: lines.map((line, i) => ({
        ...line,
        original: line.text,
        text: result.texts[i] ?? line.text,
        // Word timings belong to the original words.
        words: undefined,
      })),
      note: `Translated from ${result.source || 'the detected language'} to ${result.target} on this device (Apple Translation); the original text is in structuredContent.`,
    }
  } catch (error) {
    return fallback(`${error instanceof Error ? error.message : String(error)}`)
  }
}
