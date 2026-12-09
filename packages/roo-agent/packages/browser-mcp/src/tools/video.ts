import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { z } from 'zod/v4'
import { startCallBudget } from './call-budget'
import {
  type ContentBlock,
  defineTool,
  errorResult,
  type ToolContext,
  type ToolResult,
} from './framework'
import { writeTempToolOutputFile } from './output-file'
import { keepTabLive } from './tab-guard'
import { wrapUntrusted } from './trust-boundary'
import { clock, formatTranscript, mergeLines } from './video/captions'
import { captureFrames, FRAME_LIMITS, type FramesOutcome } from './video/frames'
import {
  durationOf,
  ensureMediaLoaded,
  evalPage,
  type MediaItem,
  type PageMedia,
  readPageMedia,
  resolveTarget,
  type Target,
} from './video/media'
import {
  embedTranscript,
  mediaTranscript,
  type TranscriptOutcome,
} from './video/transcript'
import {
  isYoutubeWatchUrl,
  type YoutubeProbe,
  youtubeProbeExpression,
} from './web-read/youtube'

/**
 * `video`: lets an agent "watch" a video in a tab.
 *
 *   info        players on the page (same-origin frames included), their
 *               source kind, DRM, caption tracks; cross-origin embeds by URL
 *   transcript  timestamped text: captions first, else on-device speech
 *               recognition of the audio (video/transcript.ts)
 *   frames      stills across the video, saved as files (video/frames.ts)
 *   watch       transcript and frames on one timeline
 *
 * Everything works in a background tab and never brings it to the front.
 * Seeking and recording change the player only for the duration of the call:
 * time, speed, mute and play state are put back afterwards.
 */

export const VIDEO_LIMITS = {
  DEFAULT_INLINE_CHARS: 12_000,
  MAX_INLINE_CHARS: 50_000,
} as const

const MEDIA_STATES = ['nothing', 'metadata', 'current frame', 'some', 'enough']

function sourceLabel(item: MediaItem): string {
  switch (item.source) {
    case 'url':
      return `file ${item.src}`
    case 'blob':
      return 'in-page file (blob)'
    case 'mse':
      return 'stream (MediaSource)'
    case 'hls':
      return `HLS stream ${item.src}`
    case 'stream':
      return 'live MediaStream (camera, call or capture)'
    default:
      return 'no source'
  }
}

function lengthLabel(item: MediaItem): string {
  if (item.duration === 'live') return 'live'
  if (item.duration === null) return 'length unknown (not loaded)'
  return clock(item.duration)
}

function describeMedia(item: MediaItem): string {
  const lines = [
    `[${item.index}] ${item.tag}${item.title ? ` "${item.title}"` : ''}${item.frameUrl ? ` in frame ${item.frameUrl}` : ''}`,
    `    ${lengthLabel(item)} · ${item.ended ? 'ended' : item.paused ? 'paused' : 'playing'} at ${clock(item.currentTime)}${item.muted ? ' · muted' : ''}${item.playbackRate !== 1 ? ` · ${item.playbackRate}x` : ''}`,
  ]
  if (item.tag === 'video') {
    lines.push(
      `    ${item.videoWidth}x${item.videoHeight} picture, shown at ${Math.round(item.rect.width)}x${Math.round(item.rect.height)} px`,
    )
  }
  lines.push(
    `    source: ${sourceLabel(item)}${item.drm ? ' · DRM-protected (EME): its audio cannot be captured and frames are usually black' : ''} · loaded: ${MEDIA_STATES[item.readyState] ?? item.readyState}`,
  )
  const tracks = item.tracks.filter(
    (t) => t.kind !== 'metadata' && t.kind !== 'chapters',
  )
  lines.push(
    tracks.length
      ? `    caption tracks: ${tracks.map((t) => [t.label, t.language, t.kind].filter(Boolean).join(' / ')).join('; ')}`
      : '    caption tracks: none',
  )
  if (item.error) lines.push(`    error: ${item.error}`)
  return lines.join('\n')
}

function targetLabel(target: Target): string {
  if (target.kind === 'embed')
    return `embed ${target.index} (${target.embed.url})`
  const { item } = target
  return `video ${item.index}${item.title ? ` "${item.title}"` : ''}, ${lengthLabel(item)}`
}

async function youtubeInfo(
  session: ProtocolApi,
  url: string,
): Promise<YoutubeProbe | undefined> {
  if (!isYoutubeWatchUrl(url)) return undefined
  return evalPage<YoutubeProbe>(session, youtubeProbeExpression()).catch(
    () => undefined,
  )
}

function infoResult(
  pageId: number,
  page: PageMedia,
  probe: YoutubeProbe | undefined,
  notes: string[],
): ToolResult {
  const lines = [
    `Page ${pageId}: ${page.title || '(untitled)'}`,
    `URL: ${page.url}`,
  ]
  if (page.media.length === 0 && page.embeds.length === 0) {
    lines.push('No video or audio found on this page.')
  }
  if (page.media.length > 0) {
    lines.push('', `Media elements (${page.media.length}):`)
    for (const item of page.media) lines.push(describeMedia(item))
  }
  if (page.embeds.length > 0) {
    lines.push(
      '',
      'Embedded players from other sites (not reachable from this page; YouTube embeds still give their captions to transcript):',
    )
    page.embeds.forEach((embed, i) => {
      lines.push(
        `[${page.media.length + i}] ${embed.host}${embed.title ? ` "${embed.title}"` : ''}: ${embed.url}`,
      )
    })
  }
  if (probe) {
    lines.push(
      '',
      probe.tracks.length
        ? `YouTube captions: ${probe.tracks.map((t) => `${t.name}${t.kind === 'asr' ? ' (auto-generated)' : ''}`).join(', ')}${probe.body ? '' : ' (listed, but not retrievable right now)'}`
        : 'YouTube captions: none (transcript will use the audio)',
    )
  }
  for (const note of notes) lines.push(`Note: ${note}`)
  return {
    content: [{ type: 'text', text: lines.join('\n') }],
    structuredContent: {
      page: pageId,
      url: page.url,
      title: page.title,
      visibility: page.visibility,
      media: page.media.map(({ tracks, ...item }) => ({
        ...item,
        tracks: tracks.map(({ mode, ...track }) => track),
      })),
      embeds: page.embeds,
      ...(probe && {
        youtube: {
          videoId: probe.videoId,
          tracks: probe.tracks,
          captionsAvailable: Boolean(probe.body),
        },
      }),
    },
  }
}

/** Inline text up to `maxChars` on a line boundary; the rest goes to a file. */
async function spill(
  text: string,
  origin: string,
  maxChars: number,
): Promise<{ inline: string; path?: string }> {
  if (text.length <= maxChars) return { inline: text }
  const path = await writeTempToolOutputFile({
    toolName: 'video',
    extension: 'txt',
    content: wrapUntrusted(text, origin),
  })
  const cut = text.lastIndexOf('\n', maxChars)
  return { inline: text.slice(0, cut > 0 ? cut : maxChars), path }
}

function continueHint(
  pageId: number,
  target: Target,
  action: string,
  next: number | undefined,
): string | undefined {
  if (next === undefined) return undefined
  const index = target.kind === 'media' ? target.item.index : target.index
  return `Stopped at ${clock(next)} to stay within this call's limits. Continue with video action="${action}" page=${pageId} index=${index} from=${Math.floor(next)}.`
}

interface VideoArgs {
  action: 'info' | 'transcript' | 'frames' | 'watch'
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
}

async function runTranscript(
  ctx: ToolContext,
  session: ProtocolApi,
  page: PageMedia,
  target: Target,
  args: VideoArgs,
): Promise<TranscriptOutcome> {
  const options = {
    from: args.from,
    to: args.to,
    source: args.source,
    language: args.language,
    speed: args.speed,
  }
  if (target.kind === 'embed') {
    return embedTranscript(ctx, target.embed, options)
  }
  return mediaTranscript({
    ctx,
    session,
    pageUrl: page.url,
    item: target.item,
    options,
  })
}

function transcriptText(outcome: TranscriptOutcome): string {
  const lines =
    outcome.kind === 'speech' ? outcome.lines : mergeLines(outcome.lines)
  return formatTranscript(lines)
}

async function transcriptResult(
  ctx: ToolContext,
  session: ProtocolApi,
  page: PageMedia,
  target: Target,
  args: VideoArgs,
  notes: string[],
): Promise<ToolResult> {
  const outcome = await runTranscript(ctx, session, page, target, args)
  const text = transcriptText(outcome)
  const header = [
    `Transcript of ${targetLabel(target)} on page ${args.page}`,
    `Source: ${outcome.source}`,
    ...[...notes, ...outcome.notes].map((note) => `Note: ${note}`),
  ]
  if (!text) {
    header.push('No speech found in this range.')
    const hint = continueHint(args.page, target, 'transcript', outcome.next)
    if (hint) header.push(hint)
    return {
      content: [{ type: 'text', text: header.join('\n') }],
      structuredContent: { source: outcome.kind, lines: 0, next: outcome.next },
    }
  }
  const { inline, path } = await spill(text, page.url, args.maxChars)
  if (path) {
    header.push(
      `Full transcript (${text.length} chars) saved to ${path}; showing the start.`,
    )
  }
  const hint = continueHint(args.page, target, 'transcript', outcome.next)
  return {
    content: [
      {
        type: 'text',
        text: `${header.join('\n')}\n\n${wrapUntrusted(inline, page.url)}${hint ? `\n\n${hint}` : ''}`,
      },
    ],
    structuredContent: {
      source: outcome.kind,
      sourceDescription: outcome.source,
      lines: outcome.lines.length,
      ...(path && { path }),
      ...(outcome.next !== undefined && { next: outcome.next }),
      segments: outcome.lines.slice(0, 2_000),
    },
  }
}

function frameContent(outcome: FramesOutcome): ContentBlock[] {
  const blocks: ContentBlock[] = []
  for (const image of outcome.inline) {
    blocks.push({ type: 'text', text: `Frame at ${clock(image.time)}:` })
    blocks.push({ type: 'image', data: image.data, mimeType: 'image/jpeg' })
  }
  return blocks
}

async function framesFor(
  ctx: ToolContext,
  session: ProtocolApi,
  target: Target,
  args: VideoArgs,
): Promise<FramesOutcome> {
  if (target.kind === 'embed') {
    throw new Error(
      `video ${target.index} is a cross-origin ${target.embed.host} player, which this page cannot reach. Open ${target.embed.url} in a tab (tabs action="new") and run video frames there.`,
    )
  }
  return captureFrames({
    session,
    item: target.item,
    options: {
      from: args.from,
      to: args.to,
      count: args.count,
      interval: args.interval,
      at: args.at,
      changesOnly: args.changesOnly,
    },
    budget: startCallBudget(ctx),
    signal: ctx.signal,
  })
}

async function framesResult(
  ctx: ToolContext,
  session: ProtocolApi,
  target: Target,
  args: VideoArgs,
  notes: string[],
): Promise<ToolResult> {
  const outcome = await framesFor(ctx, session, target, args)
  const lines = [
    `${outcome.frames.length} frame${outcome.frames.length === 1 ? '' : 's'} of ${targetLabel(target)} on page ${args.page}${outcome.frames.length ? ' (saved as JPEG files):' : '.'}`,
    ...outcome.frames.map(
      (frame) =>
        `[${clock(frame.time)}] ${frame.path} (${frame.width}x${frame.height}${frame.method === 'screen' ? ', from the screen' : ''}${frame.black ? ', black' : ''})`,
    ),
    ...[...notes, ...outcome.notes].map((note) => `Note: ${note}`),
  ]
  if (
    outcome.inline.length > 0 &&
    outcome.frames.length > outcome.inline.length
  ) {
    lines.push(
      `Showing ${outcome.inline.length} of them below; the others are in the files above.`,
    )
  }
  return {
    content: [
      { type: 'text', text: lines.join('\n') },
      ...frameContent(outcome),
    ],
    structuredContent: {
      frames: outcome.frames,
      ...(outcome.remaining.length > 0 && { remaining: outcome.remaining }),
    },
  }
}

async function watchResult(
  ctx: ToolContext,
  session: ProtocolApi,
  page: PageMedia,
  target: Target,
  args: VideoArgs,
  notes: string[],
): Promise<ToolResult> {
  const problems: string[] = []
  const transcript = await runTranscript(
    ctx,
    session,
    page,
    target,
    args,
  ).catch((error: unknown) => {
    problems.push(
      `Transcript: ${error instanceof Error ? error.message : String(error)}`,
    )
    return undefined
  })
  const frames =
    target.kind === 'media' && target.item.tag === 'video'
      ? await framesFor(ctx, session, target, args).catch((error: unknown) => {
          problems.push(
            `Frames: ${error instanceof Error ? error.message : String(error)}`,
          )
          return undefined
        })
      : undefined

  const spoken = transcript
    ? transcript.kind === 'speech'
      ? transcript.lines
      : mergeLines(transcript.lines)
    : []
  const events = [
    ...spoken.map((line) => ({
      time: line.start,
      text: `[${clock(line.start)}] ${line.text}`,
    })),
    ...(frames?.frames ?? []).map((frame) => ({
      time: frame.time,
      text: `[${clock(frame.time)}] (frame ${frame.path})`,
    })),
  ].sort((a, b) => a.time - b.time)
  const timeline = events.map((event) => event.text).join('\n')

  const header = [
    `Watched ${targetLabel(target)} on page ${args.page}`,
    transcript
      ? `Transcript source: ${transcript.source} (${spoken.length} lines)`
      : 'Transcript: none',
    `Frames: ${frames?.frames.length ?? 0}`,
    ...[...notes, ...(transcript?.notes ?? []), ...(frames?.notes ?? [])].map(
      (note) => `Note: ${note}`,
    ),
    ...problems.map((problem) => `Problem: ${problem}`),
  ]
  const { inline, path } = timeline
    ? await spill(timeline, page.url, args.maxChars)
    : { inline: '' }
  if (path) header.push(`Full timeline saved to ${path}; showing the start.`)
  const hint = continueHint(args.page, target, 'watch', transcript?.next)
  const body = inline ? `\n\n${wrapUntrusted(inline, page.url)}` : ''
  return {
    content: [
      {
        type: 'text',
        text: `${header.join('\n')}${body}${hint ? `\n\n${hint}` : ''}`,
      },
      ...(frames ? frameContent(frames) : []),
    ],
    ...(!transcript && !frames?.frames.length && { isError: true }),
    structuredContent: {
      transcriptSource: transcript?.kind,
      lines: spoken.length,
      frames: frames?.frames ?? [],
      ...(path && { path }),
      ...(transcript?.next !== undefined && { next: transcript.next }),
    },
  }
}

export const video = defineTool({
  name: 'video',
  description:
    'Watch a video or audio player in a tab, including background tabs. `info` lists players (same-origin frames too, cross-origin embeds by URL) with length, state, source kind, DRM and caption tracks. `transcript` returns timestamped text: captions first (YouTube, <track>, caption files), else the sound is transcribed on this device (direct files decode quickly; streams are recorded while the video plays muted at `speed`, so they take real time). `frames` saves JPEG stills (count, interval, explicit times, or scene changes only) and shows a few inline. `watch` does both on one timeline. The player is put back as it was. DRM video (Netflix and the like) cannot be captured; long audio continues with `from`.',
  input: z
    .object({
      action: z.enum(['info', 'transcript', 'frames', 'watch']).default('info'),
      page: z.number().int(),
      index: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('Player number from `info`; default: the main video.'),
      from: z
        .number()
        .min(0)
        .optional()
        .describe('Start, in seconds of the video.'),
      to: z
        .number()
        .min(0)
        .optional()
        .describe('End, in seconds of the video.'),
      source: z
        .enum(['auto', 'captions', 'audio'])
        .default('auto')
        .describe(
          'transcript/watch: auto (captions, else audio), captions only, or audio only (ignore captions).',
        ),
      language: z
        .string()
        .regex(/^[A-Za-z]{2,3}([-_][A-Za-z0-9]{2,8})*$/)
        .optional()
        .describe(
          'BCP 47 language of the speech, e.g. "en" or "de-DE": picks the caption track and the speech model. Default: the system language.',
        ),
      speed: z
        .number()
        .min(1)
        .max(2)
        .default(2)
        .describe(
          'Playback speed while recording a stream for transcription; 2 halves the wait with little loss of accuracy.',
        ),
      count: z
        .number()
        .int()
        .min(1)
        .max(FRAME_LIMITS.MAX_FRAMES)
        .optional()
        .describe(
          `frames/watch: number of frames spread evenly (default ${FRAME_LIMITS.DEFAULT_COUNT}); with changesOnly, the most to keep.`,
        ),
      interval: z
        .number()
        .positive()
        .optional()
        .describe('frames/watch: one frame every N seconds instead.'),
      at: z
        .array(z.number().min(0))
        .min(1)
        .max(FRAME_LIMITS.MAX_FRAMES)
        .optional()
        .describe('frames/watch: explicit times in seconds.'),
      changesOnly: z
        .boolean()
        .optional()
        .describe(
          'frames/watch: keep only frames where the picture changes (scene changes).',
        ),
      maxChars: z
        .number()
        .int()
        .min(1_000)
        .max(VIDEO_LIMITS.MAX_INLINE_CHARS)
        .default(VIDEO_LIMITS.DEFAULT_INLINE_CHARS)
        .describe(
          'Inline text budget; a longer transcript is saved to a file.',
        ),
    })
    .strict(),
  annotations: {
    title: 'Watch a video',
    // Seeking and recording move the user's player (put back afterwards).
    readOnlyHint: false,
    openWorldHint: true,
  },
  handler: async (rawArgs, ctx) => {
    const args = rawArgs as VideoArgs
    if (
      args.from !== undefined &&
      args.to !== undefined &&
      args.to <= args.from
    ) {
      return errorResult('video: `to` must be after `from`.')
    }
    const { session } = await ctx.session.pages.getSession(args.page)
    // A background tab must run like a visible one, or Chromium holds back
    // its media loading and frame production (see tab-guard keepTabLive).
    await keepTabLive(ctx.session, args.page)
    const page = await readPageMedia(session)
    const notes: string[] = []

    if (args.action === 'info') {
      for (const item of page.media) {
        if (item.readyState === 0 && item.source !== 'none') {
          const loaded = await ensureMediaLoaded(session, item)
          page.media[item.index] = loaded.item
          if (loaded.note) notes.push(`[${item.index}] ${loaded.note}`)
        }
      }
      return infoResult(
        args.page,
        page,
        await youtubeInfo(session, page.url),
        notes,
      )
    }

    let target = resolveTarget(page, args.index)
    if (typeof target === 'string') return errorResult(`video: ${target}`)
    if (target.kind === 'media') {
      const loaded = await ensureMediaLoaded(session, target.item)
      target = { kind: 'media', item: loaded.item }
      if (loaded.note) notes.push(loaded.note)
      if (
        args.action === 'frames' &&
        target.item.readyState === 0 &&
        durationOf(target.item) === null
      ) {
        return errorResult(
          `video: ${loaded.note ?? 'the player has not loaded.'}`,
        )
      }
    }

    if (args.action === 'transcript') {
      return transcriptResult(ctx, session, page, target, args, notes)
    }
    if (args.action === 'frames') {
      return framesResult(ctx, session, target, args, notes)
    }
    return watchResult(ctx, session, page, target, args, notes)
  },
})
