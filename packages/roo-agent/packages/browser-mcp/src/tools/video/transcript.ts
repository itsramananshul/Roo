import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { type CallBudget, startCallBudget } from '../call-budget'
import { abortableDelay, type ToolContext, throwIfAborted } from '../framework'
import { pageFetch, waitForSettle } from '../web-read/page-access'
import {
  isYoutubeWatchUrl,
  parseTranscript,
  type YoutubeProbe,
  youtubeProbeExpression,
} from '../web-read/youtube'
import {
  encodeWav,
  pcmTimeline,
  SILENCE_RMS,
  segmentPcm,
  videoSpeechTranscriber,
} from './audio'
import {
  clipLines,
  clock,
  looksLikeCaptionFile,
  normalizeCues,
  parseCaptionFile,
  type TranscriptLine,
} from './captions'
import { durationOf, type EmbedItem, evalPage, type MediaItem } from './media'
import {
  type DecodeResult,
  decodeAudioExpression,
  discoverCaptionFilesExpression,
  PCM_SAMPLE_RATE,
  pullPcmExpression,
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
}

export interface TranscriptOutcome {
  lines: TranscriptLine[]
  /** Where the text came from, in words. */
  source: string
  kind: 'youtube' | 'text-track' | 'caption-file' | 'speech'
  notes: string[]
  /** Media time to continue from when the call stopped early. */
  next?: number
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
): Promise<{ lines: TranscriptLine[]; probe: YoutubeProbe }> {
  const probe = await evalPage<YoutubeProbe>(session, youtubeProbeExpression())
  return { lines: youtubeLines(probe), probe }
}

async function waitForDocument(
  session: ProtocolApi,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + TRANSCRIPT_LIMITS.TAB_LOAD_MS
  while (Date.now() < deadline) {
    const state = await evalPage<string>(session, 'document.readyState').catch(
      () => 'loading',
    )
    if (state !== 'loading') return
    await abortableDelay(200, signal)
  }
}

/** Opens `url` in a background tab, runs `work` there, and closes the tab. */
async function inBackgroundTab<T>(
  ctx: ToolContext,
  url: string,
  wait: 'settle' | 'load',
  work: (session: ProtocolApi) => Promise<T>,
): Promise<T> {
  const pageId = await ctx.session.pages.newPage(url, {
    background: true,
    windowId: ctx.defaultWindowId,
    tabGroupId: ctx.defaultTabGroupId,
  })
  try {
    const { session } = await ctx.session.pages.getSession(pageId)
    await session.Page.setDownloadBehavior({ behavior: 'deny' }).catch(() => {})
    // A watch page renders its player data after load; a bare media file
    // has no text to settle, so only its document load is awaited.
    if (wait === 'settle') await waitForSettle(session, ctx.signal)
    else await waitForDocument(session, ctx.signal)
    throwIfAborted(ctx.signal)
    return await work(session)
  } finally {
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
    (session) => youtubeFromPage(session),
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
    const response = await fetch(url, { signal })
    if (!response.ok) return undefined
    const declared = Number(response.headers.get('content-length') ?? 0)
    if (declared > TRANSCRIPT_LIMITS.MAX_CAPTION_BYTES) return undefined
    const text = await response.text()
    return looksLikeCaptionFile(text) ? text : undefined
  } catch {
    return undefined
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
    const { lines, probe } = await youtubeFromPage(session)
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
  const cues = normalizeCues(track.cues)
  if (chosen && cues.length > 0) {
    const name = [chosen.label, chosen.language].filter(Boolean).join(', ')
    return {
      lines: clipLines(cues, from, to),
      source: `the video's caption track (${name || chosen.kind || 'unnamed'})`,
      kind: 'text-track',
      notes,
    }
  }

  const files = await evalPage<string[]>(
    session,
    discoverCaptionFilesExpression(item.index),
  )
  const ordered = chosen?.src
    ? [chosen.src, ...files.filter((url) => url !== chosen.src)]
    : files
  for (const url of ordered) {
    throwIfAborted(ctx.signal)
    const body = await fetchCaptionFile(session, url, ctx.signal)
    const lines = body ? normalizeCues(parseCaptionFile(body)) : []
    if (lines.length > 0) {
      return {
        lines: clipLines(lines, from, to),
        source: `the caption file ${url}`,
        kind: 'caption-file',
        notes,
      }
    }
  }
  if (track.loadError && chosen?.src) {
    notes.push(`The caption track ${chosen.src} could not be loaded.`)
  }
  return undefined
}

async function pullPcm(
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

interface CapturedAudio {
  pcm: Int16Array
  timeline: (sample: number) => number
  /** Media time the capture reached. */
  reached: number
  method: string
  /** Media seconds per audio second (playback speed while recording). */
  speed: number
}

/** Decodes [from, to) of a media file in `session`'s page. */
async function decodeIn(
  session: ProtocolApi,
  url: string,
  from: number,
  to: number | null,
  signal?: AbortSignal,
): Promise<{ result: DecodeResult; audio?: CapturedAudio }> {
  const result = await evalPage<DecodeResult>(
    session,
    decodeAudioExpression({
      url,
      from,
      to,
      maxBytes: TRANSCRIPT_LIMITS.MAX_DECODE_BYTES,
    }),
  )
  if (!result.ok || !result.samples) return { result }
  const pcm = await pullPcm(session, result.samples, signal)
  // The audio track may end before the video does (or before `to`): reaching
  // the end of the decoded audio covers the whole requested range.
  const end = from + pcm.length / PCM_SAMPLE_RATE
  const audioEnded =
    result.duration !== undefined && end >= result.duration - 0.05
  const reached = audioEnded
    ? Math.max(to ?? 0, result.duration ?? end)
    : Math.min(to ?? end, end)
  return {
    result,
    audio: {
      pcm,
      timeline: pcmTimeline({ from, sampleRate: PCM_SAMPLE_RATE, speed: 1 }),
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
): Promise<CapturedAudio | undefined> {
  const first = await decodeIn(session, item.src, from, to, ctx.signal)
  if (first.audio) return first.audio
  let failure = first.result
  if (failure.fetchFailed && /^https?:/i.test(item.src)) {
    // Usually CORS: the file's own origin may read it, with the same cookies.
    const second = await inBackgroundTab(ctx, item.src, 'load', (tab) =>
      decodeIn(tab, item.src, from, to, ctx.signal),
    )
    if (second.audio) return second.audio
    failure = second.result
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
  session: ProtocolApi
  item: MediaItem
  from: number
  to: number | null
  speed: number
  budget: CallBudget
  notes: string[]
}): Promise<CapturedAudio> {
  const { ctx, session, item, from, speed, budget, notes } = input
  const duration = durationOf(item)
  let limit =
    input.to ?? duration ?? from + TRANSCRIPT_LIMITS.MAX_RECORD_SECONDS
  limit = Math.min(limit, from + TRANSCRIPT_LIMITS.MAX_RECORD_SECONDS)
  const remainingMs = budget.remainingMs()
  if (remainingMs !== undefined) {
    const wallSeconds =
      (remainingMs * TRANSCRIPT_LIMITS.RECORD_BUDGET_SHARE) / 1000
    limit = Math.min(limit, from + Math.max(5, wallSeconds) * speed)
  }

  const started = await evalPage<RecordStartResult>(
    session,
    startRecordingExpression({ index: item.index, from, speed }),
  )
  if (!started.ok) {
    throw new Error(`cannot record the audio: ${started.error}`)
  }
  let reached = from
  let stopped: RecordStopResult
  try {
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
    stopped = await evalPage<RecordStopResult>(
      session,
      stopRecordingExpression(),
    ).catch(() => ({ samples: 0, marks: [], peak: 0, restored: false }))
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
    timeline: pcmTimeline({
      from,
      sampleRate: PCM_SAMPLE_RATE,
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

/** On-device speech recognition of [from, to) of a media element's audio. */
async function audioTranscript(
  ctx: ToolContext,
  session: ProtocolApi,
  item: MediaItem,
  options: TranscriptOptions,
  budget: CallBudget,
  notes: string[],
): Promise<TranscriptOutcome> {
  const transcriber = videoSpeechTranscriber()
  if (!transcriber) {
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
  if (duration !== null && from >= duration) {
    throw new Error(
      `from=${from} is past the end of the video (${clock(duration)}).`,
    )
  }
  const wantedTo = options.to ?? duration

  let captured: CapturedAudio | undefined
  if (item.source === 'url' || item.source === 'blob') {
    const to =
      wantedTo === null
        ? from + TRANSCRIPT_LIMITS.MAX_DECODE_SECONDS
        : Math.min(wantedTo, from + TRANSCRIPT_LIMITS.MAX_DECODE_SECONDS)
    captured = await decodeAudio(ctx, session, item, from, to, notes)
  }
  if (!captured) {
    captured = await recordAudio({
      ctx,
      session,
      item,
      from,
      to: wantedTo,
      speed: options.speed,
      budget,
      notes,
    })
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
    if (segment.rms < SILENCE_RMS) continue
    const result = await transcriber({
      audio: encodeWav(
        pcm.subarray(segment.start, segment.end),
        PCM_SAMPLE_RATE,
      ),
      mediaType: 'audio/wav',
      language: options.language,
      signal: ctx.signal,
    })
    engine = result.engine ?? engine
    const text = result.text.replace(/\s+/g, ' ').trim()
    if (text) {
      lines.push({
        start: timeline(segment.start),
        end: timeline(segment.end),
        text,
      })
    }
  }
  if (
    next === undefined &&
    wantedTo !== null &&
    captured.reached < wantedTo - 1
  ) {
    next = captured.reached
  }
  return {
    lines,
    source: `on-device speech recognition${engine ? ` (${engine})` : ''} of the audio, ${captured.method}`,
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
  return audioTranscript(ctx, session, item, options, budget, notes)
}
