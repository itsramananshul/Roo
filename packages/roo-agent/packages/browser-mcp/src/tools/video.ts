import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { z } from 'zod/v4'
import { startCallBudget } from './call-budget'
import {
  type ContentBlock,
  defineTool,
  errorResult,
  type ToolResult,
} from './framework'
import { keepTabLive } from './tab-guard'
import { wrapUntrusted } from './trust-boundary'
import {
  audioResult,
  chaptersResult,
  clipResult,
  findResult,
  gifResult,
  momentResult,
  slidesResult,
  textResult,
} from './video/actions'
import {
  continueHint,
  displayLines,
  drivePlayer,
  spill,
  targetLabel,
  transcriptFor,
  translateLines,
  translateSchema,
  translateTarget,
  VIDEO_ACTIONS,
  type VideoArgs,
  type VideoCall,
} from './video/call'
import {
  clock,
  formatTranscript,
  mergeLines,
  type TranscriptLine,
} from './video/captions'
import { captureFrames, FRAME_LIMITS, type FramesOutcome } from './video/frames'
import {
  durationOf,
  ensureMediaLoaded,
  evalPage,
  type MediaItem,
  type PageMedia,
  readPageMedia,
  resolveTarget,
} from './video/media'
import type { TranscriptOutcome } from './video/transcript'
import { tabRelation, VideoWorkspace } from './video/workspace'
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
 *               recognition of the audio (video/transcript.ts), optionally
 *               with word timings and on-device translation
 *   frames      stills across the video, saved as files (video/frames.ts)
 *   watch       transcript and frames on one timeline
 *   text        on-device text recognition of frames (video/screen-text.ts)
 *   slides      one picture per slide with its text, PDF/PPTX (video/slides.ts)
 *   chapters    candidate chapters and key moments (video/chapters.ts)
 *   moment      what is said and shown at a time; find: when words are
 *               said or shown (video/search.ts)
 *   clip / gif / audio  WebM, GIF, WAV/M4A files of a range (video/export.ts)
 *
 * Reading happens in the named tab. Seeking, playing and recording happen in
 * an agent-owned, muted copy of the page when the user can see the tab or it
 * is not the agent's own (video/workspace.ts); an agent's own background tab
 * is used directly. Either way the player is put back afterwards.
 */

export const VIDEO_LIMITS = {
  DEFAULT_INLINE_CHARS: 12_000,
  MAX_INLINE_CHARS: 50_000,
} as const

const MEDIA_STATES = ['nothing', 'metadata', 'current frame', 'some', 'enough']

/** A source address shortened for display only; media use keeps it whole. */
function displaySrc(src: string): string {
  if (src.startsWith('data:')) return `${src.slice(0, 40)}…`
  return src.length > 500 ? src.slice(0, 500) : src
}

function sourceLabel(item: MediaItem): string {
  switch (item.source) {
    case 'url':
      return `file ${displaySrc(item.src)}`
    case 'blob':
      return 'in-page file (blob)'
    case 'mse':
      return 'stream (MediaSource)'
    case 'hls':
      return `HLS stream ${displaySrc(item.src)}`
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
        src: displaySrc(item.src),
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

async function transcriptResult(call: VideoCall): Promise<ToolResult> {
  const { args } = call
  const outcome = await transcriptFor(call, {
    from: args.from,
    to: args.to,
    words: args.words,
  })
  let lines = displayLines(outcome, (l) => mergeLines(l))
  const notes = [...call.notes, ...outcome.notes]
  if (args.words && outcome.kind !== 'speech') {
    notes.push(
      'Captions carry no per-word timings; use source="audio" to get them from on-device speech recognition.',
    )
  }
  if (args.translate) {
    const translated = await translateLines(
      lines,
      args.translate,
      args.language,
      call.ctx.signal,
    )
    lines = translated.lines
    notes.push(translated.note)
  }
  const text = formatTranscript(lines)
  const header = [
    `Transcript of ${targetLabel(call.target)} on page ${args.page}`,
    `Source: ${outcome.source}`,
    ...[...new Set(notes)].map((note) => `Note: ${note}`),
  ]
  if (!text) {
    header.push('No speech found in this range.')
    const hint = continueHint(call, 'transcript', outcome.next)
    if (hint) header.push(hint)
    return {
      content: [{ type: 'text', text: header.join('\n') }],
      structuredContent: { source: outcome.kind, lines: 0, next: outcome.next },
    }
  }
  const { inline, path } = await spill(text, call.page.url, args.maxChars)
  if (path) {
    header.push(
      `Full transcript (${text.length} chars) saved to ${path}; showing the start.`,
    )
  }
  const timed = lines.some((line) => line.words?.length)
  if (timed) {
    header.push(
      'Per-word timings are in structuredContent (segments[].words: text, start, end in seconds, confidence).',
    )
  }
  const hint = continueHint(call, 'transcript', outcome.next)
  return {
    content: [
      {
        type: 'text',
        text: `${header.join('\n')}\n\n${wrapUntrusted(inline, call.page.url)}${hint ? `\n\n${hint}` : ''}`,
      },
    ],
    structuredContent: {
      source: outcome.kind,
      sourceDescription: outcome.source,
      lines: lines.length,
      ...(path && { path }),
      ...(outcome.next !== undefined && { next: outcome.next }),
      segments: lines.slice(0, 2_000),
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

async function framesFor(call: VideoCall): Promise<FramesOutcome> {
  const { target, args } = call
  if (target.kind === 'embed') {
    throw new Error(
      `video ${target.index} is a cross-origin ${target.embed.host} player, which this page cannot reach. Open ${target.embed.url} in a tab (tabs action="new") and run video frames there.`,
    )
  }
  const { session, item } = await drivePlayer(call)
  return captureFrames({
    session,
    item,
    options: {
      from: args.from,
      to: args.to,
      count: args.count,
      interval: args.interval,
      at: args.at,
      changesOnly: args.changesOnly,
    },
    budget: call.budget,
    signal: call.ctx.signal,
  })
}

async function framesResult(call: VideoCall): Promise<ToolResult> {
  const outcome = await framesFor(call)
  const lines = [
    `${outcome.frames.length} frame${outcome.frames.length === 1 ? '' : 's'} of ${targetLabel(call.target)} on page ${call.args.page}${outcome.frames.length ? ' (saved as JPEG files):' : '.'}`,
    ...outcome.frames.map(
      (frame) =>
        `[${clock(frame.time)}] ${frame.path} (${frame.width}x${frame.height}${frame.method === 'screen' ? ', from the screen' : ''}${frame.black ? ', black' : ''})`,
    ),
    ...[...call.notes, ...outcome.notes].map((note) => `Note: ${note}`),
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

async function watchResult(call: VideoCall): Promise<ToolResult> {
  const { target, args } = call
  const problems: string[] = []
  const transcript: TranscriptOutcome | undefined = await transcriptFor(call, {
    from: args.from,
    to: args.to,
    words: args.words,
  }).catch((error: unknown) => {
    problems.push(
      `Transcript: ${error instanceof Error ? error.message : String(error)}`,
    )
    return undefined
  })
  const frames =
    target.kind === 'media' && target.item.tag === 'video'
      ? await framesFor(call).catch((error: unknown) => {
          problems.push(
            `Frames: ${error instanceof Error ? error.message : String(error)}`,
          )
          return undefined
        })
      : undefined

  let spoken: TranscriptLine[] = transcript
    ? displayLines(transcript, (l) => mergeLines(l))
    : []
  const notes = [
    ...call.notes,
    ...(transcript?.notes ?? []),
    ...(frames?.notes ?? []),
  ]
  if (args.translate && spoken.length) {
    const translated = await translateLines(
      spoken,
      args.translate,
      args.language,
      call.ctx.signal,
    )
    spoken = translated.lines
    notes.push(translated.note)
  }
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
    ...[...new Set(notes)].map((note) => `Note: ${note}`),
    ...problems.map((problem) => `Problem: ${problem}`),
  ]
  const { inline, path } = timeline
    ? await spill(timeline, call.page.url, args.maxChars)
    : { inline: '' }
  if (path) header.push(`Full timeline saved to ${path}; showing the start.`)
  const hint = continueHint(call, 'watch', transcript?.next)
  const body = inline ? `\n\n${wrapUntrusted(inline, call.page.url)}` : ''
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

const ACTION_RESULTS: Record<
  Exclude<VideoArgs['action'], 'info'>,
  (call: VideoCall) => Promise<ToolResult>
> = {
  transcript: transcriptResult,
  frames: framesResult,
  watch: watchResult,
  text: textResult,
  slides: slidesResult,
  chapters: chaptersResult,
  moment: momentResult,
  find: findResult,
  clip: clipResult,
  gif: gifResult,
  audio: audioResult,
}

/** Actions that need a picture, so a player that has not loaded is an error. */
const NEEDS_LOADED = new Set(['frames', 'text', 'slides', 'gif'])

export const video = defineTool({
  name: 'video',
  description: [
    'Watch, read and cut a video or audio player in a tab, including background tabs. Seeking and playing never happen in front of the user: when the tab is the one shown, or is not your own, the work runs in a hidden, muted copy of the page that is closed afterwards (if the page cannot be reopened, e.g. after a form POST, it falls back to the tab itself and says so).',
    '`info` lists players with length, state, source kind, DRM and caption tracks.',
    '`transcript` returns timestamped text: captions first, else on-device speech recognition (direct files decode quickly; streams play muted at `speed`, in real time / speed). `words`=true adds per-word timings; `translate`=true translates into English (or give a language, e.g. "es"). Translation runs on this device with Apple Translation, only for language pairs already downloaded on this Mac (System Settings → General → Language & Region → Translation Languages); Roo cannot download a missing pair itself (macOS only offers that through an on-screen prompt), so then the original text comes back and you translate it yourself.',
    '`frames` saves JPEG stills (count, interval, at, or changesOnly); `watch` puts transcript and frames on one timeline.',
    '`text` reads the text on screen (slides, code, equations, whiteboards) with on-device OCR, with confidences and boxes: once per distinct screen by default (a screen shown again or built up step by step is read once, with every time it was shown); `at` or changesOnly=false reads frames at those times instead.',
    '`slides` finds each slide of a lecture or talk (one picture per slide, build-ups and repeats merged), reads its text and exports a PDF (`format` pdf|pptx|both|none) with pictures, text and times.',
    '`chapters` returns candidate chapters and key moments with times, transcript excerpts, key terms and frame/slide references, combining slide and scene changes, speech pauses and topic shifts; write the titles and summary yourself.',
    '`moment` with `time` ("14:05" or seconds) returns what is said around it (± `window` s), the picture at it and its screen text. `find` with `query` (word, phrase or list) returns when it is said (word-accurate with on-device speech) and shown on screen (`searchIn` both|speech|screen).',
    '`clip` saves `from`–`to` as WebM (recorded in real time), `gif` makes an animated GIF (`fps`, `width`), `audio` saves the sound as WAV or M4A (`format`).',
    'Transcripts and slide scans are reused within the session, so asking several questions about one video is cheap after the first. DRM video (Netflix and the like) cannot be captured; long work continues with `from`. For audio files or podcast URLs that are not on a page, use the audio tool.',
  ].join(' '),
  input: z
    .object({
      action: z.enum(VIDEO_ACTIONS).default('info'),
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
          'Where transcripts come from: auto (captions, else audio), captions only, or audio only (on-device speech; gives word timings).',
        ),
      language: z
        .string()
        .regex(/^[A-Za-z]{2,3}([-_][A-Za-z0-9]{2,8})*$/)
        .optional()
        .describe(
          'BCP 47 language of the speech (and screen text), e.g. "en" or "de-DE". Default: the system language / detected.',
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
          `frames/watch: number of frames (default ${FRAME_LIMITS.DEFAULT_COUNT}); with changesOnly, the most to keep. text/slides: most screens. chapters: how many chapters.`,
        ),
      interval: z
        .number()
        .positive()
        .optional()
        .describe(
          'frames/watch/text: one frame every N seconds. slides/chapters/find: how often to check for a slide change (default 2 s).',
        ),
      at: z
        .array(z.number().min(0))
        .min(1)
        .max(FRAME_LIMITS.MAX_FRAMES)
        .optional()
        .describe('frames/watch/text: explicit times in seconds.'),
      changesOnly: z
        .boolean()
        .optional()
        .describe(
          'frames/watch/text: keep only frames where the picture changes (scene changes).',
        ),
      words: z
        .boolean()
        .optional()
        .describe(
          'transcript/watch: include per-word timings (on-device speech only).',
        ),
      translate: translateSchema.describe(
        'transcript/watch/moment: translate the transcript on this device: true for English (the default target), or a language such as "es".',
      ),
      time: z
        .union([z.number().min(0), z.string().min(1).max(20)])
        .optional()
        .describe('moment: the time, as seconds or "mm:ss" / "h:mm:ss".'),
      window: z
        .number()
        .min(2)
        .max(300)
        .optional()
        .describe(
          'moment: seconds of transcript before and after (default 20).',
        ),
      query: z
        .union([
          z.string().min(1).max(200),
          z.array(z.string().min(1).max(200)).min(1).max(10),
        ])
        .optional()
        .describe('find: a word or phrase, or a list of them.'),
      searchIn: z
        .enum(['both', 'speech', 'screen'])
        .optional()
        .describe(
          'find: look in what is said, what is shown, or both (default).',
        ),
      format: z
        .enum(['pdf', 'pptx', 'both', 'none', 'wav', 'm4a'])
        .optional()
        .describe(
          'slides: pdf (default), pptx, both or none. audio: wav (default) or m4a.',
        ),
      fps: z
        .number()
        .min(1)
        .max(15)
        .optional()
        .describe('gif: frames per second (default 8).'),
      width: z
        .number()
        .int()
        .min(120)
        .max(960)
        .optional()
        .describe('gif: width in pixels (default 480).'),
      maxChars: z
        .number()
        .int()
        .min(1_000)
        .max(VIDEO_LIMITS.MAX_INLINE_CHARS)
        .default(VIDEO_LIMITS.DEFAULT_INLINE_CHARS)
        .describe('Inline text budget; longer output is saved to a file.'),
    })
    .strict(),
  annotations: {
    title: 'Watch a video',
    // Seeking and recording drive a player (a hidden copy when the user could
    // see it; the agent's own tab otherwise; put back afterwards).
    readOnlyHint: false,
    openWorldHint: true,
  },
  handler: async (rawArgs, ctx) => {
    const args = {
      ...(rawArgs as VideoArgs),
      translate: translateTarget(
        (rawArgs as { translate?: unknown }).translate,
      ),
    }
    if (
      args.from !== undefined &&
      args.to !== undefined &&
      args.to <= args.from
    ) {
      return errorResult('video: `to` must be after `from`.')
    }
    const { session } = await ctx.session.pages.getSession(args.page)
    // The tool reads any tab but changes only the caller's own (or a hidden
    // copy, see video/workspace.ts): a user's tab is never kept live or made
    // to load its player from here.
    const relation = tabRelation(ctx.session, ctx, args.page)
    const mayTouch = relation === 'own' || relation === 'unchecked'
    // A background tab must run like a visible one, or Chromium holds back
    // its media loading and frame production (see tab-guard keepTabLive).
    if (mayTouch) await keepTabLive(ctx.session, args.page)
    const page = await readPageMedia(session)
    const notes: string[] = []

    if (args.action === 'info') {
      for (const item of page.media) {
        if (mayTouch && item.readyState === 0 && item.source !== 'none') {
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
    if (target.kind === 'media' && mayTouch) {
      const loaded = await ensureMediaLoaded(session, target.item)
      target = { kind: 'media', item: loaded.item }
      if (loaded.note) notes.push(loaded.note)
      if (
        NEEDS_LOADED.has(args.action) &&
        target.item.readyState === 0 &&
        durationOf(target.item) === null
      ) {
        return errorResult(
          `video: ${loaded.note ?? 'the player has not loaded.'}`,
        )
      }
    }

    const workspace =
      target.kind === 'media'
        ? new VideoWorkspace(ctx, args.page, page.url, session, target.item)
        : undefined
    const call: VideoCall = {
      ctx,
      session,
      page,
      target,
      args,
      notes,
      budget: startCallBudget(ctx),
      ...(workspace && { workspace }),
    }
    try {
      const result = await ACTION_RESULTS[args.action](call)
      const where = await workspace?.describe()
      const extra = [...(workspace?.notes ?? []), ...(where ? [where] : [])]
      if (extra.length > 0) {
        result.content.push({
          type: 'text',
          text: extra.map((note) => `Note: ${note}`).join('\n'),
        })
      }
      return result
    } finally {
      await workspace?.close()
    }
  },
})
