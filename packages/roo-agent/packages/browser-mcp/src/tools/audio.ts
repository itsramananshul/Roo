import { open, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { makeTemporaryFolder } from '@roo/shared/private-folder'
import { z } from 'zod/v4'
import { resolveReadableDocumentPath } from '../documents/read-policy'
import { type CallBudget, startCallBudget } from './call-budget'
import {
  defineTool,
  errorResult,
  type ToolContext,
  type ToolResult,
} from './framework'
import { noteOutputSource } from './output-file'
import { ownFile } from './own-file'
import { guardedFetch, readBody } from './stall-guard'
import { wrapUntrusted } from './trust-boundary'
import { pcmTimeline, videoSpeechTranscriber } from './video/audio'
import {
  spill,
  translateLines,
  translateSchema,
  translateTarget,
} from './video/call'
import { clock, formatTranscript, type TranscriptLine } from './video/captions'
import { audioConverter } from './video/native'
import { PCM_SAMPLE_RATE } from './video/page-scripts'
import {
  type CapturedAudio,
  decodeIn,
  decodeOwnFile,
  inBackgroundTab,
  recognizeCaptured,
  TRANSCRIPT_LIMITS,
} from './video/transcript'
import {
  listVoiceMemos,
  pickVoiceMemo,
  type VoiceMemo,
  VoiceMemosError,
  voiceMemoPath,
  voiceMemosAccessHelp,
} from './voice-memos'

/**
 * `audio`: transcribes sound that is not playing in a page, with the same
 * on-device speech recognition (and word timings) as the `video` tool:
 *
 *   url   a podcast episode or any audio file on the web: fetched and decoded
 *         by the browser in a muted background tab (the user's cookies apply);
 *         if the browser cannot decode it or it is too large, it is
 *         downloaded and decoded on this Mac by AVFoundation instead
 *   path  a local file (a download, a voice memo the user saved or dragged
 *         into Downloads or the workspace) under the same read rules as
 *         document_read: decoded on this Mac by AVFoundation
 *
 * Audio is cut into ~30 s pieces at quiet moments and recognized on this
 * device; nothing is sent to a cloud service. Long files continue with `from`.
 */

export const AUDIO_LIMITS = {
  /** Largest file downloaded for local decoding. */
  MAX_DOWNLOAD_BYTES: 2 * 1024 * 1024 * 1024,
  DEFAULT_INLINE_CHARS: 12_000,
  MAX_INLINE_CHARS: 50_000,
} as const

/** 16-bit PCM samples of a WAV file (the first data chunk), with its format. */
export function parseWav(bytes: Uint8Array): {
  pcm: Int16Array
  sampleRate: number
  channels: number
} {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const ascii = (offset: number) =>
    String.fromCharCode(
      bytes[offset] as number,
      bytes[offset + 1] as number,
      bytes[offset + 2] as number,
      bytes[offset + 3] as number,
    )
  if (bytes.length < 12 || ascii(0) !== 'RIFF' || ascii(8) !== 'WAVE') {
    throw new Error('not a WAV file')
  }
  let offset = 12
  let sampleRate = 0
  let channels = 0
  let bits = 0
  while (offset + 8 <= bytes.length) {
    const id = ascii(offset)
    const size = view.getUint32(offset + 4, true)
    const body = offset + 8
    if (id === 'fmt ') {
      channels = view.getUint16(body + 2, true)
      sampleRate = view.getUint32(body + 4, true)
      bits = view.getUint16(body + 14, true)
    } else if (id === 'data') {
      if (bits !== 16) throw new Error(`unsupported WAV (${bits}-bit)`)
      const length = Math.min(size, bytes.length - body) & ~1
      const copy = bytes.slice(body, body + length)
      return {
        pcm: new Int16Array(copy.buffer, copy.byteOffset, length / 2),
        sampleRate,
        channels,
      }
    }
    offset = body + size + (size % 2)
  }
  throw new Error('the WAV file has no audio data')
}

interface AudioInput {
  action: 'transcribe' | 'voice_memos'
  url?: string
  path?: string
  memo?: 'latest' | number
  count: number
  from?: number
  to?: number
  language?: string
  words: boolean
  translate?: string
  maxChars: number
}

interface Decoded {
  captured: Pick<CapturedAudio, 'pcm' | 'timeline' | 'speed'>
  /** Media time the decoded audio reaches. */
  reached: number
  /** Whole length of the file, when known. */
  duration?: number
  method: string
  notes: string[]
}

/** Decodes [from, to) of a local file to speech PCM with the on-device converter. */
async function decodeLocal(
  ctx: ToolContext,
  file: string,
  from: number,
  to: number | undefined,
  method: string,
): Promise<Decoded> {
  const convert = audioConverter()
  if (!convert) {
    throw new Error(
      'decoding audio files needs Roo’s on-device audio helper, which is not available here.',
    )
  }
  const limit = from + TRANSCRIPT_LIMITS.MAX_DECODE_SECONDS
  const end = to === undefined ? limit : Math.min(to, limit)
  const dir = await makeTemporaryFolder('audio')
  try {
    const output = join(dir, 'speech.wav')
    const result = await convert({
      input: file,
      output,
      format: 'wav',
      from,
      to: end,
      sampleRate: PCM_SAMPLE_RATE,
      channels: 1,
      signal: ctx.signal,
    })
    const wav = parseWav(new Uint8Array(await readFile(output)))
    const reached = from + wav.pcm.length / PCM_SAMPLE_RATE
    return {
      captured: {
        pcm: wav.pcm,
        timeline: pcmTimeline({ from, sampleRate: PCM_SAMPLE_RATE, speed: 1 }),
        speed: 1,
      },
      reached,
      ...(result.sourceDuration !== undefined && {
        duration: result.sourceDuration,
      }),
      method,
      notes: [],
    }
  } finally {
    // It may be someone's voice: never leave the copy on disk.
    await rm(dir, { recursive: true, force: true })
  }
}

const EXTENSION_BY_TYPE: Record<string, string> = {
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/aac': '.aac',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/wave': '.wav',
  'audio/aiff': '.aiff',
  'audio/x-aiff': '.aiff',
  'audio/flac': '.flac',
  'audio/x-flac': '.flac',
  'audio/x-caf': '.caf',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
}

/** File extension for a downloaded file: from the URL path, else its type. */
export function audioExtension(url: string, contentType: string): string {
  try {
    const match = /\.([a-z0-9]{2,5})$/i.exec(new URL(url).pathname)
    if (match) return `.${(match[1] as string).toLowerCase()}`
  } catch {}
  const type = contentType.split(';')[0]?.trim().toLowerCase() ?? ''
  return EXTENSION_BY_TYPE[type] ?? ''
}

/** Downloads `url` to a private temp file (no browser session). */
async function download(
  ctx: ToolContext,
  url: string,
  dir: string,
): Promise<string> {
  const { response, watch } = await guardedFetch(
    url,
    { redirect: 'follow' },
    ctx.signal,
  )
  try {
    if (!response.ok || !response.body) {
      throw new Error(`downloading it failed (HTTP ${response.status})`)
    }
    const type = response.headers.get('content-type') ?? ''
    if (/text\/html|application\/xhtml/i.test(type)) {
      await response.body.cancel().catch(() => {})
      throw new Error(
        'the URL is a web page, not an audio file; open it in a tab and use video action="info" / "transcript" on its player',
      )
    }
    const declared = Number(response.headers.get('content-length') ?? 0)
    if (declared > AUDIO_LIMITS.MAX_DOWNLOAD_BYTES) {
      await response.body.cancel().catch(() => {})
      throw new Error(
        `the file is ${(declared / 1024 / 1024 / 1024).toFixed(1)} GB, more than Roo downloads for transcription`,
      )
    }
    // AVFoundation identifies some formats by their extension.
    const path = join(dir, `download${audioExtension(url, type)}`)
    const file = await open(path, 'w', 0o600)
    try {
      // A server that goes silent mid-file ends the download with a
      // FetchStalledError instead of holding the call (stall-guard.ts).
      const written = await readBody(
        response,
        watch,
        AUDIO_LIMITS.MAX_DOWNLOAD_BYTES,
        async (chunk) => {
          await file.write(chunk)
        },
      )
      if (!written) throw new Error('the file is too large to transcribe')
    } finally {
      await file.close()
    }
    return path
  } finally {
    watch.dispose()
  }
}

/** Decodes [from, to) of an audio URL: the browser first, this Mac second. */
async function decodeUrl(
  ctx: ToolContext,
  url: string,
  from: number,
  to: number | undefined,
): Promise<Decoded> {
  const notes: string[] = []
  const limit = from + TRANSCRIPT_LIMITS.MAX_DECODE_SECONDS
  const end = to === undefined ? limit : Math.min(to, limit)
  // Outside the try: a refused file must not be downloaded instead.
  const own = await ownFile(url)
  let failure: string
  try {
    const decoded = own
      ? await decodeOwnFile(ctx, own, from, end)
      : await inBackgroundTab(ctx, url, 'load', (session) =>
          decodeIn(session, url, from, end, ctx.signal),
        )
    if (decoded.audio) {
      return {
        captured: decoded.audio,
        reached: decoded.audio.reached,
        ...(decoded.result.duration !== undefined && {
          duration: decoded.result.duration,
        }),
        method: 'fetched and decoded by the browser',
        notes,
      }
    }
    failure =
      decoded.result.error === 'too large'
        ? `it is larger than the ${TRANSCRIPT_LIMITS.MAX_DECODE_BYTES / 1024 / 1024} MB the browser decodes at once`
        : (decoded.result.error ?? 'unknown error')
  } catch (error) {
    if (ctx.signal?.aborted) throw error
    failure = error instanceof Error ? error.message : String(error)
  }
  if (!audioConverter()) {
    throw new Error(`the browser could not decode the audio (${failure}).`)
  }
  notes.push(
    `The browser could not decode it (${failure}); it was downloaded (without your browser session) and decoded on this Mac instead.`,
  )
  const dir = await makeTemporaryFolder('audio-dl')
  try {
    const file = await download(ctx, url, dir)
    const local = await decodeLocal(
      ctx,
      file,
      from,
      to,
      'downloaded and decoded on this Mac',
    )
    return { ...local, notes: [...notes, ...local.notes] }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** Decodes the asked-for range of the url, path or voice memo. */
async function decodeSource(
  ctx: ToolContext,
  args: AudioInput,
  from: number,
): Promise<{ label: string; origin: string; decoded: Decoded }> {
  const fromLibrary =
    'read from the Voice Memos library and decoded on this Mac'
  if (args.memo !== undefined) {
    const memo = await pickVoiceMemo(args.memo)
    noteOutputSource(pathToFileURL(memo.path).href)
    // The title is the user's text: it stays out of the header (it is in
    // action="voice_memos", fenced).
    return {
      label: `the voice memo ${memo.path}${memo.date ? ` (recorded ${memo.date.slice(0, 16).replace('T', ' ')} UTC)` : ''}`,
      origin: `file://${memo.path}`,
      decoded: await decodeLocal(ctx, memo.path, from, args.to, fromLibrary),
    }
  }
  if (args.path || args.url?.startsWith('file:')) {
    const raw = args.path ?? fileURLToPath(args.url as string)
    // The Voice Memos library is readable here (read-only), beyond
    // document_read's places.
    const memoPath = await voiceMemoPath(raw)
    const path = memoPath ?? (await resolveReadableDocumentPath(raw)).path
    noteOutputSource(pathToFileURL(path).href)
    return {
      label: path,
      origin: `file://${path}`,
      decoded: await decodeLocal(
        ctx,
        path,
        from,
        args.to,
        memoPath ? fromLibrary : 'decoded on this Mac',
      ),
    }
  }
  const url = args.url as string
  return {
    label: url,
    origin: url,
    decoded: await decodeUrl(ctx, url, from, args.to),
  }
}

async function transcribeAudio(
  ctx: ToolContext,
  args: AudioInput,
  budget: CallBudget,
): Promise<ToolResult> {
  if (!videoSpeechTranscriber()) {
    return errorResult(
      'audio: on-device speech recognition is not available here.',
    )
  }
  const from = Math.max(0, args.from ?? 0)
  if (args.url && !/^(https?|file):/i.test(args.url)) {
    return errorResult('audio: `url` must be an http(s) or file URL.')
  }
  const { label, origin, decoded } = await decodeSource(ctx, args, from)
  const recognized = await recognizeCaptured({
    ctx,
    captured: decoded.captured,
    language: args.language,
    words: args.words,
    budget,
  })
  const wantedEnd = args.to ?? decoded.duration
  const realEnd =
    decoded.duration === undefined
      ? wantedEnd
      : Math.min(wantedEnd ?? decoded.duration, decoded.duration)
  let next = recognized.next
  if (
    next === undefined &&
    realEnd !== undefined &&
    decoded.reached < realEnd - 1
  ) {
    next = decoded.reached
  }
  let lines: TranscriptLine[] = recognized.lines
  const notes = [...decoded.notes]
  if (args.words && lines.length && !lines.some((l) => l.words?.length)) {
    notes.push(
      `The speech engine (${recognized.engine || 'unknown'}) gives no per-word timings; lines are timed per recognized segment.`,
    )
  }
  if (args.translate) {
    const translated = await translateLines(
      lines,
      args.translate,
      args.language,
      ctx.signal,
    )
    lines = translated.lines
    notes.push(translated.note)
  }
  const text = formatTranscript(lines)
  const header = [
    `Transcript of ${label}${decoded.duration !== undefined ? ` (${clock(decoded.duration)})` : ''}`,
    `Source: on-device speech recognition${recognized.engine ? ` (${recognized.engine})` : ''}, ${decoded.method}`,
    ...notes.map((note) => `Note: ${note}`),
  ]
  const continueText =
    next === undefined
      ? ''
      : `\n\nStopped at ${clock(next)} to stay within this call's limits. Continue with audio ${args.memo !== undefined ? `memo=${JSON.stringify(args.memo)}` : args.path ? `path=${JSON.stringify(args.path)}` : `url=${JSON.stringify(args.url)}`} from=${Math.floor(next)}.`
  if (!text) {
    return {
      content: [
        {
          type: 'text',
          text: `${header.join('\n')}\nNo speech found in this range.${continueText}`,
        },
      ],
      structuredContent: { lines: 0, ...(next !== undefined && { next }) },
    }
  }
  const { inline, path } = await spill(text, origin, args.maxChars, 'audio')
  if (path) header.push(`Full transcript saved to ${path}; showing the start.`)
  if (lines.some((line) => line.words?.length)) {
    header.push(
      'Per-word timings are in structuredContent (segments[].words: text, start, end in seconds, confidence).',
    )
  }
  return {
    content: [
      {
        type: 'text',
        text: `${header.join('\n')}\n\n${wrapUntrusted(inline, origin)}${continueText}`,
      },
    ],
    structuredContent: {
      engine: recognized.engine,
      lines: lines.length,
      ...(decoded.duration !== undefined && { duration: decoded.duration }),
      ...(path && { path }),
      ...(next !== undefined && { next }),
      segments: lines.slice(0, 2_000),
    },
  }
}

function memoLine(memo: VoiceMemo, index: number): string {
  const when = memo.date
    ? memo.date.slice(0, 16).replace('T', ' ')
    : 'date unknown'
  const length =
    memo.duration !== undefined ? clock(memo.duration) : 'length unknown'
  return `${index + 1}. ${memo.title} — ${when} UTC, ${length}${memo.inICloudOnly ? ' (only in iCloud, not on this Mac yet)' : ''}\n   ${memo.path}`
}

async function voiceMemosResult(count: number): Promise<ToolResult> {
  const { memos, total, titles } = await listVoiceMemos(count)
  const header = [
    `${total} voice memo${total === 1 ? '' : 's'} in the Voice Memos library${total > memos.length ? `; the ${memos.length} newest` : ''}, newest first. Transcribe one with audio memo=<number> (or memo="latest").`,
    ...(titles
      ? []
      : [
          "Note: the app's recordings database could not be read, so titles are file names.",
        ]),
  ]
  const body = memos.map(memoLine).join('\n')
  return {
    content: [
      {
        type: 'text',
        text: `${header.join('\n')}${body ? `\n\n${wrapUntrusted(body, 'voice-memos')}` : ''}`,
      },
    ],
    structuredContent: { total, memos },
  }
}

export const audio = defineTool({
  name: 'audio',
  description:
    'Transcribe audio that is not playing in a page, on this device: a podcast episode or audio file URL (`url`, fetched with the browser and your session; downloaded and decoded locally if the browser cannot), a local file (`path`: Downloads, the workspace or a file a tool gave you, as for document_read), or a recording from the Voice Memos app (`memo`="latest" or a number from action="voice_memos", which lists recent memos with title, date and length; read only, and macOS may ask the user once to let Roo access data from other apps). Returns timestamped lines; `words`=true adds per-word timings. `translate`=true translates into English (or give a language, e.g. "es") with Apple Translation on this device, only for language pairs already downloaded on this Mac; Roo cannot download a missing pair itself (macOS only offers that through an on-screen prompt), so then the original text comes back and you translate it yourself. Long files stop at the call limit and continue with `from`. For a player on a web page, use the video tool.',
  input: z
    .object({
      action: z
        .enum(['transcribe', 'voice_memos'])
        .default('transcribe')
        .describe(
          'transcribe (default) a url, path or memo; voice_memos lists recent Voice Memos recordings.',
        ),
      url: z
        .string()
        .url()
        .optional()
        .describe('Audio file URL (http, https or file).'),
      memo: z
        .union([z.literal('latest'), z.number().int().min(1)])
        .optional()
        .describe(
          'A Voice Memos recording: "latest" or its number in action="voice_memos" (1 = newest).',
        ),
      count: z
        .number()
        .int()
        .min(1)
        .max(200)
        .default(20)
        .describe('voice_memos: how many recent memos to list.'),
      path: z
        .string()
        .min(1)
        .optional()
        .describe('Absolute path of a local audio file (or video with sound).'),
      from: z.number().min(0).optional().describe('Start, in seconds.'),
      to: z.number().min(0).optional().describe('End, in seconds.'),
      language: z
        .string()
        .regex(/^[A-Za-z]{2,3}([-_][A-Za-z0-9]{2,8})*$/)
        .optional()
        .describe(
          'BCP 47 language of the speech, e.g. "en" or "es-MX". Default: the system language.',
        ),
      words: z.boolean().default(false).describe('Include per-word timings.'),
      translate: translateSchema.describe(
        'Translate on this device: true for English (the default target), or a language such as "es".',
      ),
      maxChars: z
        .number()
        .int()
        .min(1_000)
        .max(AUDIO_LIMITS.MAX_INLINE_CHARS)
        .default(AUDIO_LIMITS.DEFAULT_INLINE_CHARS)
        .describe(
          'Inline text budget; a longer transcript is saved to a file.',
        ),
    })
    .strict(),
  annotations: {
    title: 'Transcribe audio',
    readOnlyHint: true,
    openWorldHint: true,
  },
  handler: async (rawArgs, ctx) => {
    const args = {
      ...(rawArgs as AudioInput),
      translate: translateTarget(
        (rawArgs as { translate?: unknown }).translate,
      ),
    }
    try {
      if (args.action === 'voice_memos')
        return await voiceMemosResult(args.count)
      const sources = [args.url, args.path, args.memo].filter(
        (value) => value !== undefined,
      )
      if (sources.length !== 1) {
        return errorResult('audio: give one of `url`, `path` or `memo`.')
      }
      if (
        args.from !== undefined &&
        args.to !== undefined &&
        args.to <= args.from
      ) {
        return errorResult('audio: `to` must be after `from`.')
      }
      return await transcribeAudio(ctx, args, startCallBudget(ctx))
    } catch (error) {
      if (error instanceof VoiceMemosError) {
        if (error.code === 'denied') {
          return errorResult(`audio: ${await voiceMemosAccessHelp()}`)
        }
        return errorResult(`audio: ${error.message}`)
      }
      throw error
    }
  },
})
