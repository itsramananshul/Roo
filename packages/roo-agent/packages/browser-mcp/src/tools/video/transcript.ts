import { open } from 'node:fs/promises'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { type CallBudget, startCallBudget } from '../call-budget'
import {
  abortable,
  abortableDelay,
  type ToolContext,
  throwIfAborted,
} from '../framework'
import { type OwnFile, ownFile } from '../own-file'
import { guardedFetch, readText } from '../stall-guard'
import { pageFetch, waitForSettle } from '../web-read/page-access'
import {
  isYoutubeWatchUrl,
  parseTranscript,
  type YoutubeProbe,
  youtubeProbeExpression,
} from '../web-read/youtube'
import {
  encodeWav,
  loudestRms,
  pcmTimeline,
  SILENCE_RMS,
  segmentPcm,
  videoSpeechTranscriber,
} from './audio'
import {
  cleanCueText,
  clipLines,
  clock,
  isThumbnailFile,
  linesFromWords,
  looksLikeCaptionFile,
  normalizeCues,
  parseCaptionFile,
  type TimedWord,
  type TranscriptLine,
} from './captions'
import { durationOf, type EmbedItem, evalPage, type MediaItem } from './media'
import {
  type DecodeResult,
  decodeAudioExpression,
  discoverCaptionFilesExpression,
  PCM_SAMPLE_RATE,
  pullPcmExpression,
  pushFileExpression,
  type RecordStartResult,
  type RecordStatus,
  type RecordStopResult,
  readTextTrackExpression,
  recordingStatusExpression,
  releasePcmExpression,
  startRecordingExpression,
  stopRecordingExpression,
  type TextTrackRead,
} from './page-scripts'
import { openMutedTab } from './workspace'

/**
 * `video` transcript: a timestamped transcript from the best source there is.
 *
 *   captions first
 *     YouTube watch page        -> the web_read YouTube extractor (youtube.ts)
 *     <track>/in-band tracks    -> cues read with the track set to 'hidden'
 *     caption files on the page -> .vtt/.srt the page links or loaded
 *     YouTube embed             -> its watch page, in a background tab
 *   then the audio, recognized on this machine
 *     file URL / Blob           -> fetched with the page's session, decoded
 *                                  by Web Audio faster than real time
 *                                  (Roo's own files are read from disk and
 *                                  decoded in a blank tab, never in the page)
 *     MediaSource / HLS / other -> recorded while the element plays muted
 *                                  (real time divided by `speed`)
 *
 * Audio work is bounded per call (and by the caller's time budget); what is
 * left is returned as `next`, the time to continue from.
 */

export const TRANSCRIPT_LIMITS = {
  /** Largest file decoded in the page (the renderer holds it twice). */
  MAX_DECODE_BYTES: 300 * 1024 * 1024,
  /** Most media seconds decoded and recognized per call. */
  MAX_DECODE_SECONDS: 30 * 60,
  /** Most media seconds recorded per call (real time / speed). */
  MAX_RECORD_SECONDS: 20 * 60,
  /** Target media seconds per recognized segment (one timestamp each). */
  SEGMENT_SECONDS: 30,
  /** Bytes of one of Roo's own files handed to a blank tab per evaluate. */
  PUSH_BYTES: 3 * 1024 * 1024,
  /** Samples pulled from the page per evaluate (one minute, ~2.6 MB base64). */
  PULL_SAMPLES: PCM_SAMPLE_RATE * 60,
  /** A recording whose video time stops moving this long is ended. */
  STALL_MS: 20_000,
  POLL_MS: 1_000,
  /** Share of the remaining call budget a recording may use. */
  RECORD_BUDGET_SHARE: 0.6,
  /** How long a background tab may take to open a media file. */
  TAB_LOAD_MS: 15_000,
  /** Caption files fetched without the browser session (public files). */
  MAX_CAPTION_BYTES: 5 * 1024 * 1024,
} as const

export type TranscriptSourceChoice = 'auto' | 'captions' | 'audio'

export interface TranscriptOptions {
  from?: number
  to?: number
  source: TranscriptSourceChoice
  language?: string
  speed: number
  /** Ask the speech engine for per-word timings. */
  words?: boolean
}

/** The session and element a recording may play (see workspace.ts). */
export type DrivePlayer = () => Promise<{
  session: ProtocolApi
  item: MediaItem
}>

export interface TranscriptOutcome {
  lines: TranscriptLine[]
  /** Where the text came from, in words. */
  source: string
  kind: 'youtube' | 'text-track' | 'caption-file' | 'speech'
  notes: string[]
  /** Media time to continue from when the call stopped early. */
  next?: number
  /** Captions that had loaded only part of the requested range. */
  partial?: boolean
}

function youtubeLines(probe: YoutubeProbe): TranscriptLine[] {
  const segments = probe.body ? parseTranscript(probe.body) : []
  return segments.map((segment, i) => {
    const start = segment.startMs / 1000
    const following = segments[i + 1]
    return {
      start,
      end: following ? following.startMs / 1000 : start,
      text: segment.text,
    }
  })
}

function youtubeTrackName(probe: YoutubeProbe): string {
  if (!probe.chosen) return 'captions'
  return `${probe.chosen.name}${probe.chosen.kind === 'asr' ? ', auto-generated' : ''}`
}

/** A YouTube watch URL for an embed, or undefined for other players. */
export function youtubeWatchUrlForEmbed(raw: string): string | undefined {
  try {
    const url = new URL(raw)
    if (!/(^|\.)(youtube\.com|youtube-nocookie\.com)$/i.test(url.hostname)) {
      return isYoutubeWatchUrl(raw) ? raw : undefined
    }
    const id = /^\/embed\/([\w-]{6,})/.exec(url.pathname)?.[1]
    return id ? `https://www.youtube.com/watch?v=${id}` : undefined
  } catch {
    return undefined
  }
}

async function youtubeFromPage(
  session: ProtocolApi,
  language?: string,
): Promise<{ lines: TranscriptLine[]; probe: YoutubeProbe }> {
  const probe = await evalPage<YoutubeProbe>(
    session,
    youtubeProbeExpression(language),
  )
  return { lines: youtubeLines(probe), probe }
}

/**
 * Opens `url` in a muted background tab, runs `work` there, and closes the
 * tab. Players in it never make a sound (a watch page or a media file would
 * otherwise autoplay).
 */
export async function inBackgroundTab<T>(
  ctx: ToolContext,
  url: string,
  wait: 'settle' | 'load',
  work: (session: ProtocolApi) => Promise<T>,
): Promise<T> {
  const { pageId, session, release } = await openMutedTab(ctx, url)
  try {
    // A watch page renders its player data after load; a bare media file
    // has no text to settle, so its document load (awaited above) is enough.
    if (wait === 'settle') await waitForSettle(session, ctx.signal)
    throwIfAborted(ctx.signal)
    return await work(session)
  } finally {
    await release()
    await ctx.session.pages.close(pageId).catch(() => {})
  }
}

/** Transcript of a cross-origin embed: only YouTube embeds can be read. */
export async function embedTranscript(
  ctx: ToolContext,
  embed: EmbedItem,
  options: TranscriptOptions,
): Promise<TranscriptOutcome> {
  const watch = youtubeWatchUrlForEmbed(embed.url)
  if (!watch || options.source === 'audio') {
    throw new Error(
      `video is a cross-origin ${embed.host} player, which this page cannot reach. Open ${watch ?? embed.url} in a tab (tabs action="new") and run video there.`,
    )
  }
  const { lines, probe } = await inBackgroundTab(
    ctx,
    watch,
    'settle',
    (session) => youtubeFromPage(session, options.language),
  )
  if (lines.length === 0) {
    throw new Error(
      probe.tracks.length
        ? `the embedded YouTube video lists captions (${probe.tracks.map((t) => t.lang).join(', ')}) but they could not be fetched. Open ${watch} in a tab and run video transcript source="audio" there.`
        : `the embedded YouTube video has no captions. Open ${watch} in a tab and run video transcript source="audio" there.`,
    )
  }
  return {
    lines: clipLines(lines, options.from ?? 0, options.to ?? null),
    source: `YouTube captions (${youtubeTrackName(probe)}) of the embedded video ${watch}`,
    kind: 'youtube',
    notes: [],
  }
}

async function fetchCaptionFile(
  session: ProtocolApi,
  url: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const inPage = await pageFetch(session, url).catch(() => undefined)
  if (inPage?.ok && looksLikeCaptionFile(inPage.text)) return inPage.text
  // A cross-origin file the page may not read: public caption files are
  // usually served to anyone, so fetch it without the browser session.
  try {
    const { response, watch } = await guardedFetch(url, {}, signal)
    try {
      if (!response.ok) return undefined
      const declared = Number(response.headers.get('content-length') ?? 0)
      if (declared > TRANSCRIPT_LIMITS.MAX_CAPTION_BYTES) return undefined
      const text = await readText(response, watch)
      return looksLikeCaptionFile(text) ? text : undefined
    } finally {
      watch.dispose()
    }
  } catch {
    return undefined
  }
}

/**
 * A caption file that is one numbered piece of a set (`sub-0.vtt`,
 * `sub-1.vtt`): its series key and the numbers that order the pieces.
 */
function captionFileSeries(
  url: string,
): { key: string; order: number[] } | undefined {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return undefined
  }
  const path = `${parsed.pathname}${parsed.search}${parsed.hash}`
  const numbers = path.match(/\d+/g)
  if (!numbers || numbers.length === 0) return undefined
  return {
    key: `${parsed.origin}${path.replace(/\d+/g, '#')}`,
    order: numbers.map(Number),
  }
}

function compareNumbers(a: number[], b: number[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const diff = (a[i] as number) - (b[i] as number)
    if (diff !== 0) return diff
  }
  return a.length - b.length
}

/**
 * Joins caption pieces in order. Pieces with absolute times keep them; pieces
 * whose cues start again at zero are shifted to follow the one before.
 */
function combineCaptionPieces(
  pieces: { url: string; lines: TranscriptLine[]; order: number[] }[],
): TranscriptLine[] {
  const sorted = [...pieces].sort((a, b) => compareNumbers(a.order, b.order))
  const combined: TranscriptLine[] = []
  let coveredEnd = 0
  for (const piece of sorted) {
    const first = piece.lines.reduce(
      (min, line) => Math.min(min, line.start),
      Number.POSITIVE_INFINITY,
    )
    const last = piece.lines.reduce(
      (max, line) => Math.max(max, line.end, line.start),
      Number.NEGATIVE_INFINITY,
    )
    const pieceOffset =
      combined.length > 0 && first < coveredEnd - 0.5 ? coveredEnd : 0
    for (const line of piece.lines) {
      combined.push({
        ...line,
        start: line.start + pieceOffset,
        end: line.end + pieceOffset,
      })
    }
    coveredEnd = Math.max(coveredEnd, last + pieceOffset)
  }
  return normalizeCues(combined)
}

/** Whether captions have loaded only up to part of the requested range. */
function captionCoverage(
  cues: TranscriptLine[],
  duration: number | null,
  from: number,
  to: number | null,
): { partial: boolean; next?: number; note?: string } {
  if (duration === null || !Number.isFinite(duration) || cues.length === 0) {
    return { partial: false }
  }
  const wantedEnd = Math.min(to ?? duration, duration)
  const coveredEnd = cues.reduce(
    (end, cue) => Math.max(end, cue.end, cue.start),
    0,
  )
  if (coveredEnd >= wantedEnd - 2) return { partial: false }
  return {
    partial: true,
    ...(coveredEnd > from + 0.01 && { next: coveredEnd }),
    note: `The captions loaded so far cover only up to ${clock(coveredEnd)} of ${clock(wantedEnd)}; more may load as the video plays.`,
  }
}

/** Captions for a media element, or undefined when it has none. */
async function captionsFor(
  ctx: ToolContext,
  session: ProtocolApi,
  pageUrl: string,
  item: MediaItem,
  options: TranscriptOptions,
  notes: string[],
): Promise<TranscriptOutcome | undefined> {
  const from = options.from ?? 0
  const to = options.to ?? null
  if (isYoutubeWatchUrl(pageUrl)) {
    const { lines, probe } = await youtubeFromPage(session, options.language)
    if (lines.length > 0) {
      return {
        lines: clipLines(lines, from, to),
        source: `YouTube captions (${youtubeTrackName(probe)})`,
        kind: 'youtube',
        notes,
      }
    }
    notes.push(
      probe.tracks.length
        ? `YouTube lists captions (${probe.tracks.map((t) => t.lang).join(', ')}) but they could not be fetched.`
        : 'This YouTube video has no captions.',
    )
  }

  const track = await evalPage<TextTrackRead>(
    session,
    readTextTrackExpression(item.index, options.language),
  )
  const chosen = track.chosen === null ? undefined : track.tracks[track.chosen]
  const cues = normalizeCues(
    track.cues.map((cue) => ({ ...cue, text: cleanCueText(cue.text) })),
  )
  if (chosen && cues.length > 0) {
    const name = [chosen.label, chosen.language].filter(Boolean).join(', ')
    const coverage = captionCoverage(cues, durationOf(item), from, to)
    if (coverage.note) notes.push(coverage.note)
    return {
      lines: clipLines(cues, from, to),
      source: `the video's caption track (${name || chosen.kind || 'unnamed'})`,
      kind: 'text-track',
      notes,
      ...(coverage.partial && { partial: true }),
      ...(coverage.next !== undefined && { next: coverage.next }),
    }
  }

  const files = await evalPage<string[]>(
    session,
    discoverCaptionFilesExpression(item.index),
  )
  const ordered = chosen?.src
    ? [chosen.src, ...files.filter((url) => url !== chosen.src)]
    : files
  let primary:
    | {
        url: string
        lines: TranscriptLine[]
        series: { key: string; order: number[] } | undefined
      }
    | undefined
  for (const url of ordered) {
    throwIfAborted(ctx.signal)
    const body = await fetchCaptionFile(session, url, ctx.signal)
    const lines = body ? normalizeCues(parseCaptionFile(body)) : []
    if (lines.length > 0 && !isThumbnailFile(lines)) {
      primary = { url, lines, series: captionFileSeries(url) }
      break
    }
  }
  if (primary) {
    const pieces: { url: string; lines: TranscriptLine[]; order: number[] }[] =
      [
        {
          url: primary.url,
          lines: primary.lines,
          order: primary.series?.order ?? [],
        },
      ]
    if (primary.series) {
      for (const url of ordered) {
        if (url === primary.url) continue
        const series = captionFileSeries(url)
        if (!series || series.key !== primary.series.key) continue
        throwIfAborted(ctx.signal)
        const body = await fetchCaptionFile(session, url, ctx.signal)
        const lines = body ? normalizeCues(parseCaptionFile(body)) : []
        if (lines.length > 0 && !isThumbnailFile(lines)) {
          pieces.push({ url, lines, order: series.order })
        }
      }
    }
    if (pieces.length > 1) {
      notes.push(
        `Combined ${pieces.length} caption files that are parts of one set.`,
      )
    }
    const all = pieces.length > 1 ? combineCaptionPieces(pieces) : primary.lines
    const coverage = captionCoverage(all, durationOf(item), from, to)
    if (coverage.note) notes.push(coverage.note)
    return {
      lines: clipLines(all, from, to),
      source:
        pieces.length > 1
          ? `the caption files ${pieces.map((piece) => piece.url).join(', ')}`
          : `the caption file ${primary.url}`,
      kind: 'caption-file',
      notes,
      ...(coverage.partial && { partial: true }),
      ...(coverage.next !== undefined && { next: coverage.next }),
    }
  }
  if (track.loadError && chosen?.src) {
    notes.push(`The caption track ${chosen.src} could not be loaded.`)
  }
  return undefined
}

export async function pullPcm(
  session: ProtocolApi,
  samples: number,
  signal?: AbortSignal,
): Promise<Int16Array> {
  const pcm = new Int16Array(samples)
  try {
    for (
      let start = 0;
      start < samples;
      start += TRANSCRIPT_LIMITS.PULL_SAMPLES
    ) {
      throwIfAborted(signal)
      const count = Math.min(TRANSCRIPT_LIMITS.PULL_SAMPLES, samples - start)
      const base64 = await evalPage<string | null>(
        session,
        pullPcmExpression(start, count),
      )
      if (!base64) throw new Error('the recorded audio is gone from the page')
      const bytes = Buffer.from(base64, 'base64')
      pcm.set(
        new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2),
        start,
      )
    }
  } finally {
    await evalPage(session, releasePcmExpression()).catch(() => {})
  }
  return pcm
}

export interface CapturedAudio {
  /** Interleaved when `channels` is 2. */
  pcm: Int16Array
  sampleRate: number
  channels: 1 | 2
  /** Media time of a sample frame (not interleaved sample) offset. */
  timeline: (sample: number) => number
  /** Media time the capture reached. */
  reached: number
  method: string
  /** Media seconds per audio second (playback speed while recording). */
  speed: number
}

export interface PcmFormat {
  sampleRate: number
  channels: 1 | 2
}

/** What speech engines want. */
export const SPEECH_PCM: PcmFormat = {
  sampleRate: PCM_SAMPLE_RATE,
  channels: 1,
}

/** Hands a blank tab a file from disk, a part at a time. */
async function pushFile(
  session: ProtocolApi,
  path: string,
  signal?: AbortSignal,
): Promise<void> {
  const file = await open(path)
  try {
    const part = Buffer.alloc(TRANSCRIPT_LIMITS.PUSH_BYTES)
    for (let first = true; ; first = false) {
      throwIfAborted(signal)
      const { bytesRead } = await file.read(part, 0, part.length)
      if (bytesRead === 0) return
      await evalPage(
        session,
        pushFileExpression(part.toString('base64', 0, bytesRead), first),
      )
    }
  } finally {
    await file.close()
  }
}

export interface Decoding {
  result: DecodeResult
  audio?: CapturedAudio
}

/**
 * Decodes [from, to) of a file of Roo's own in a blank tab that only Roo
 * knows. The page that named the file must not get it: its scripts could
 * read it, and it may be any website.
 */
export async function decodeOwnFile(
  ctx: ToolContext,
  file: OwnFile,
  from: number,
  to: number | null,
  format?: PcmFormat,
): Promise<Decoding> {
  if (file.size > TRANSCRIPT_LIMITS.MAX_DECODE_BYTES) {
    return { result: { ok: false, bytes: file.size, error: 'too large' } }
  }
  return inBackgroundTab(ctx, 'about:blank', 'load', async (tab) => {
    await pushFile(tab, file.path, ctx.signal)
    return decodeIn(tab, null, from, to, ctx.signal, format)
  })
}

/**
 * Decodes [from, to) of a media file in `session`'s page, which fetches
 * `url`, or holds the file already when that is null (pushFile).
 */
export async function decodeIn(
  session: ProtocolApi,
  url: string | null,
  from: number,
  to: number | null,
  signal?: AbortSignal,
  format: PcmFormat = SPEECH_PCM,
): Promise<Decoding> {
  const result = await evalPage<DecodeResult>(
    session,
    decodeAudioExpression({
      url,
      from,
      to,
      maxBytes: TRANSCRIPT_LIMITS.MAX_DECODE_BYTES,
      sampleRate: format.sampleRate,
      channels: format.channels,
    }),
  )
  if (!result.ok || !result.samples) return { result }
  const pcm = await pullPcm(session, result.samples, signal)
  // The audio track may end before the video does (or before `to`): reaching
  // the end of the decoded audio covers the whole requested range.
  const end = from + pcm.length / format.channels / format.sampleRate
  const audioEnded =
    result.duration !== undefined && end >= result.duration - 0.05
  const reached = audioEnded
    ? Math.max(to ?? 0, result.duration ?? end)
    : Math.min(to ?? end, end)
  return {
    result,
    audio: {
      pcm,
      sampleRate: format.sampleRate,
      channels: format.channels,
      timeline: pcmTimeline({ from, sampleRate: format.sampleRate, speed: 1 }),
      reached,
      method: 'decoded from the media file',
      speed: 1,
    },
  }
}

async function decodeAudio(
  ctx: ToolContext,
  session: ProtocolApi,
  item: MediaItem,
  from: number,
  to: number | null,
  notes: string[],
  format: PcmFormat,
): Promise<CapturedAudio | undefined> {
  const own = await ownFile(item.src)
  const first = own
    ? await decodeOwnFile(ctx, own, from, to, format)
    : await decodeIn(session, item.src, from, to, ctx.signal, format)
  if (first.audio) return first.audio
  let failure = first.result
  if (failure.fetchFailed && /^https?:/i.test(item.src)) {
    // Usually CORS: the file's own origin may read it, with the same cookies.
    try {
      const second = await inBackgroundTab(ctx, item.src, 'load', (tab) =>
        decodeIn(tab, item.src, from, to, ctx.signal, format),
      )
      if (second.audio) return second.audio
      failure = second.result
    } catch (error) {
      if (ctx.signal?.aborted) throw error
      // A file served as a download makes the tab stop (net::ERR_ABORTED):
      // fall through to recording the player's audio instead.
      failure = {
        ok: false,
        fetchFailed: true,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }
  if (failure.error === 'too large') {
    notes.push(
      `The media file is ${((failure.bytes ?? 0) / 1024 / 1024).toFixed(0)} MB, more than the ${TRANSCRIPT_LIMITS.MAX_DECODE_BYTES / 1024 / 1024} MB decoded at once, so its audio was recorded instead.`,
    )
  } else {
    notes.push(
      `The media file could not be decoded directly (${failure.error ?? 'unknown error'}), so its audio was recorded instead.`,
    )
  }
  return undefined
}

async function recordAudio(input: {
  ctx: ToolContext
  drive: DrivePlayer
  item: MediaItem
  from: number
  to: number | null
  speed: number
  budget: CallBudget
  notes: string[]
  sampleRate: number
}): Promise<CapturedAudio> {
  const { ctx, item, from, speed, budget, notes, sampleRate } = input
  const { session, item: player } = await input.drive()
  const duration = durationOf(item)
  const live = item.duration === 'live' || player.duration === 'live'
  const origin =
    live && Number.isFinite(player.currentTime) ? player.currentTime : from
  let limit =
    input.to ?? duration ?? origin + TRANSCRIPT_LIMITS.MAX_RECORD_SECONDS
  limit = Math.max(
    origin,
    Math.min(limit, origin + TRANSCRIPT_LIMITS.MAX_RECORD_SECONDS),
  )
  const remainingMs = budget.remainingMs()
  if (remainingMs !== undefined) {
    const wallSeconds =
      (remainingMs * TRANSCRIPT_LIMITS.RECORD_BUDGET_SHARE) / 1000
    limit = Math.min(limit, origin + Math.max(5, wallSeconds) * speed)
  }

  throwIfAborted(ctx.signal)
  let started: RecordStartResult | undefined
  let reached = origin
  let stopped: RecordStopResult = {
    samples: 0,
    marks: [],
    peak: 0,
    restored: false,
  }
  try {
    started = await abortable(
      evalPage<RecordStartResult>(
        session,
        startRecordingExpression({
          index: player.index,
          from,
          speed,
          sampleRate,
        }),
        { userGesture: true },
      ),
      ctx.signal,
    )
    if (!started.ok) {
      throw new Error(`cannot record the audio: ${started.error}`)
    }
    let lastTime = -1
    let lastMove = Date.now()
    for (;;) {
      await abortableDelay(TRANSCRIPT_LIMITS.POLL_MS, ctx.signal)
      const status = await evalPage<RecordStatus>(
        session,
        recordingStatusExpression(),
      )
      if (!status.running) {
        notes.push('The recording was interrupted (the page reloaded).')
        break
      }
      reached = Math.max(reached, status.time)
      if (status.ended || status.time >= limit) break
      if (status.time !== lastTime) {
        lastTime = status.time
        lastMove = Date.now()
      } else if (Date.now() - lastMove > TRANSCRIPT_LIMITS.STALL_MS) {
        notes.push(
          status.paused
            ? `Playback was paused at ${clock(status.time)} (by the page or the user); the transcript stops there.`
            : `Playback stalled at ${clock(status.time)} (buffering); the transcript stops there.`,
        )
        break
      }
    }
  } finally {
    // A start that failed has put the player back itself.
    if (started?.ok !== false) {
      const stopping = evalPage<RecordStopResult>(
        session,
        stopRecordingExpression(),
        { userGesture: true },
      ).catch(() => stopped)
      // After Stop the page puts the player back without anyone waiting: a
      // stalled one takes long, and a hidden copy has to be closed now.
      if (!ctx.signal?.aborted) stopped = await stopping
    }
  }
  if (!stopped.restored) {
    notes.push(
      'The video was playing before; the browser did not let it resume, so it is paused now.',
    )
  }
  if (stopped.samples > 0 && stopped.peak === 0) {
    notes.push(
      'Only silence was captured: the video may have no sound here, or the browser blocked capturing it (cross-origin media).',
    )
  }
  const pcm =
    stopped.samples > 0
      ? await pullPcm(session, stopped.samples, ctx.signal)
      : new Int16Array(0)
  return {
    pcm,
    sampleRate,
    channels: 1,
    timeline: pcmTimeline({
      from,
      sampleRate,
      speed,
      marks: stopped.marks,
    }),
    reached: Math.min(reached, limit),
    method:
      speed === 1
        ? 'recorded while the video played muted'
        : `recorded while the video played muted at ${speed}x`,
    speed,
  }
}

/**
 * [from, to) of a media element's audio as PCM: a direct file is fetched and
 * decoded faster than real time; anything else is recorded while the element
 * plays muted (in the player `drive` hands out). Recording is bounded by the
 * call budget; `reached` says how far it got.
 */
export async function captureMediaAudio(input: {
  ctx: ToolContext
  session: ProtocolApi
  item: MediaItem
  drive: DrivePlayer
  from: number
  to: number | null
  speed: number
  budget: CallBudget
  notes: string[]
  format: PcmFormat
  /** Most media seconds decoded at once. */
  maxDecodeSeconds?: number
}): Promise<CapturedAudio> {
  const { ctx, session, item, from, notes, format } = input
  if (item.drm) {
    throw new Error(
      'the video is DRM-protected (Encrypted Media Extensions): browsers do not let pages read or record its audio.',
    )
  }
  const duration = durationOf(item)
  if (duration !== null && from >= duration) {
    throw new Error(
      `from=${from} is past the end of the video (${clock(duration)}).`,
    )
  }
  const wantedTo = input.to ?? duration
  if (item.source === 'url' || item.source === 'blob') {
    const most = input.maxDecodeSeconds ?? TRANSCRIPT_LIMITS.MAX_DECODE_SECONDS
    const to = wantedTo === null ? from + most : Math.min(wantedTo, from + most)
    const decoded = await decodeAudio(
      ctx,
      session,
      item,
      from,
      to,
      notes,
      format,
    )
    if (decoded) return decoded
  }
  return recordAudio({
    ctx,
    drive: input.drive,
    item,
    from,
    to: wantedTo,
    speed: input.speed,
    budget: input.budget,
    notes,
    sampleRate: format.sampleRate,
  })
}

/**
 * Speech recognition of captured 16 kHz mono PCM, in ~30 s segments cut at
 * quiet moments. With `words`, each segment's word timings are mapped onto
 * the media timeline and the lines are rebuilt from them (exact starts).
 * Stops at the call budget and returns where to continue.
 */
export async function recognizeCaptured(input: {
  ctx: ToolContext
  captured: Pick<CapturedAudio, 'pcm' | 'timeline' | 'speed'>
  language?: string
  words?: boolean
  budget: CallBudget
}): Promise<{ lines: TranscriptLine[]; engine: string; next?: number }> {
  const { ctx, captured, budget } = input
  const transcriber = videoSpeechTranscriber()
  if (!transcriber) {
    throw new Error('on-device speech recognition is not available here.')
  }
  const { pcm, timeline } = captured
  const segments = segmentPcm(
    pcm,
    PCM_SAMPLE_RATE,
    Math.round(
      (TRANSCRIPT_LIMITS.SEGMENT_SECONDS * PCM_SAMPLE_RATE) / captured.speed,
    ),
  )
  const lines: TranscriptLine[] = []
  let next: number | undefined
  let engine = ''
  for (const segment of segments) {
    throwIfAborted(ctx.signal)
    if (budget.expired()) {
      next = timeline(segment.start)
      break
    }
    if (
      segment.rms < SILENCE_RMS &&
      loudestRms(pcm, segment.start, segment.end, PCM_SAMPLE_RATE) < SILENCE_RMS
    )
      continue
    let result: Awaited<ReturnType<typeof transcriber>>
    try {
      result = await transcriber({
        audio: encodeWav(
          pcm.subarray(segment.start, segment.end),
          PCM_SAMPLE_RATE,
        ),
        mediaType: 'audio/wav',
        language: input.language,
        ...(input.words && { words: true }),
        signal: ctx.signal,
      })
    } catch (error) {
      // A stretch of music or noise with no words is an empty result, not a
      // failure of the whole recording.
      if (/No speech detected/i.test(String(error))) continue
      throw error
    }
    engine = result.engine ?? engine
    const timed: TimedWord[] = (result.words ?? []).map((word) => ({
      text: word.text,
      start: timeline(segment.start + Math.round(word.start * PCM_SAMPLE_RATE)),
      end: timeline(segment.start + Math.round(word.end * PCM_SAMPLE_RATE)),
      ...(word.confidence !== undefined && { confidence: word.confidence }),
    }))
    if (input.words && timed.length > 0) {
      lines.push(...linesFromWords(timed))
      continue
    }
    const text = result.text.replace(/\s+/g, ' ').trim()
    if (text) {
      lines.push({
        start: timeline(segment.start),
        end: timeline(segment.end),
        text,
      })
    }
  }
  return { lines, engine, ...(next !== undefined && { next }) }
}

/** On-device speech recognition of [from, to) of a media element's audio. */
async function audioTranscript(input: {
  ctx: ToolContext
  session: ProtocolApi
  item: MediaItem
  drive: DrivePlayer
  options: TranscriptOptions
  budget: CallBudget
  notes: string[]
}): Promise<TranscriptOutcome> {
  const { ctx, session, item, options, budget, notes } = input
  if (!videoSpeechTranscriber()) {
    throw new Error(
      'on-device speech recognition is not available here, and the video has no captions.',
    )
  }
  if (item.drm) {
    throw new Error(
      'the video is DRM-protected (Encrypted Media Extensions): browsers do not let pages read or record its audio, and it has no captions Roo could read.',
    )
  }
  const duration = durationOf(item)
  const from = Math.max(0, options.from ?? 0)
  const wantedTo = options.to ?? duration
  const captured = await captureMediaAudio({
    ctx,
    session,
    item,
    drive: input.drive,
    from,
    to: wantedTo,
    speed: options.speed,
    budget,
    notes,
    format: SPEECH_PCM,
  })
  const recognized = await recognizeCaptured({
    ctx,
    captured,
    language: options.language,
    words: options.words,
    budget,
  })
  let next = recognized.next
  const realTo =
    duration !== null && wantedTo !== null
      ? Math.min(wantedTo, duration)
      : wantedTo
  if (next === undefined && realTo !== null && captured.reached < realTo - 1) {
    next = captured.reached
  }
  if (options.words && recognized.lines.length > 0) {
    if (!recognized.lines.some((line) => line.words?.length)) {
      notes.push(
        `The speech engine (${recognized.engine || 'unknown'}) gives no per-word timings; lines are timed per recognized segment.`,
      )
    }
  }
  return {
    lines: recognized.lines,
    source: `on-device speech recognition${recognized.engine ? ` (${recognized.engine})` : ''} of the audio, ${captured.method}`,
    kind: 'speech',
    notes,
    ...(next !== undefined && { next }),
  }
}

/** The transcript of media element `item`, captions first, then its audio. */
export async function mediaTranscript(input: {
  ctx: ToolContext
  session: ProtocolApi
  pageUrl: string
  item: MediaItem
  options: TranscriptOptions
  budget?: CallBudget
  /** Where a stream may be played to record it; default: in place. */
  drive?: DrivePlayer
}): Promise<TranscriptOutcome> {
  const { ctx, session, pageUrl, item, options } = input
  const budget = input.budget ?? startCallBudget(ctx)
  const notes: string[] = []
  if (options.source !== 'audio') {
    const captions = await captionsFor(
      ctx,
      session,
      pageUrl,
      item,
      options,
      notes,
    )
    if (captions) return captions
    if (options.source === 'captions') {
      throw new Error(
        `this video has no captions Roo can read${notes.length ? ` (${notes.join(' ')})` : ''}. Use source="audio" to transcribe its sound on this device.`,
      )
    }
    notes.push('No captions found; transcribed the audio instead.')
  }
  return audioTranscript({
    ctx,
    session,
    item,
    drive: input.drive ?? (async () => ({ session, item })),
    options,
    budget,
    notes,
  })
}
