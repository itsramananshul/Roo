import { mkdtemp, open, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod/v4'
import { resolveReadableDocumentPath } from '../documents/read-policy'
import { type CallBudget, startCallBudget } from './call-budget'
import {
  defineTool,
  errorResult,
  type ToolContext,
  type ToolResult,
} from './framework'
import { wrapUntrusted } from './trust-boundary'
import { pcmTimeline, videoSpeechTranscriber } from './video/audio'
import { spill, translateLines } from './video/call'
import { clock, formatTranscript, type TranscriptLine } from './video/captions'
import { audioConverter } from './video/native'
import { PCM_SAMPLE_RATE } from './video/page-scripts'
import {
  type CapturedAudio,
  decodeIn,
  inBackgroundTab,
  recognizeCaptured,
  TRANSCRIPT_LIMITS,
} from './video/transcript'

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
  url?: string
  path?: string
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
  const dir = await mkdtemp(join(tmpdir(), 'roo-audio-'))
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
  const response = await fetch(url, { signal: ctx.signal, redirect: 'follow' })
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
  const reader = response.body.getReader()
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > AUDIO_LIMITS.MAX_DOWNLOAD_BYTES) {
        throw new Error('the file is too large to transcribe')
      }
      await file.write(value)
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  } finally {
    await file.close()
  }
  return path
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
  let failure: string
  try {
    const decoded = await inBackgroundTab(ctx, url, 'load', (session) =>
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
  const dir = await mkdtemp(join(tmpdir(), 'roo-audio-dl-'))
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
  let label: string
  let decoded: Decoded
  let origin: string
  const fileUrl = args.url?.startsWith('file:')
  if (args.path || fileUrl) {
    const raw = args.path ?? fileURLToPath(args.url as string)
    const file = await resolveReadableDocumentPath(raw)
    label = file.path
    origin = `file://${file.path}`
    decoded = await decodeLocal(
      ctx,
      file.path,
      from,
      args.to,
      'decoded on this Mac',
    )
  } else {
    const url = args.url as string
    if (!/^https?:\/\//i.test(url)) {
      return errorResult('audio: `url` must be an http(s) or file URL.')
    }
    label = url
    origin = url
    decoded = await decodeUrl(ctx, url, from, args.to)
  }
  const recognized = await recognizeCaptured({
    ctx,
    captured: decoded.captured,
    language: args.language,
    words: args.words,
    budget,
  })
  const wantedEnd = args.to ?? decoded.duration
  let next = recognized.next
  if (
    next === undefined &&
    wantedEnd !== undefined &&
    decoded.reached < wantedEnd - 1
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
      : `\n\nStopped at ${clock(next)} to stay within this call's limits. Continue with audio ${args.path ? `path=${JSON.stringify(args.path)}` : `url=${JSON.stringify(args.url)}`} from=${Math.floor(next)}.`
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

export const audio = defineTool({
  name: 'audio',
  description:
    'Transcribe audio that is not playing in a page, on this device: a podcast episode or audio file URL (`url`, fetched with the browser and your session; downloaded and decoded locally if the browser cannot), or a local file (`path`: a download, or a voice memo the user saved to Downloads or the workspace; the same read rules as document_read apply, and the Voice Memos library itself is not readable). Returns timestamped lines; `words`=true adds per-word timings; `translate`="fr" translates on this device when Apple Translation has the languages, otherwise it says to translate yourself. Long files stop at the call limit and continue with `from`. For a player on a web page, use the video tool.',
  input: z
    .object({
      url: z
        .string()
        .url()
        .optional()
        .describe('Audio file URL (http, https or file).'),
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
      translate: z
        .string()
        .regex(/^[A-Za-z]{2,3}([-_][A-Za-z0-9]{2,8})*$/)
        .optional()
        .describe('BCP 47 language to translate into, on this device.'),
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
    const args = rawArgs as AudioInput
    if (Boolean(args.url) === Boolean(args.path)) {
      return errorResult('audio: give either `url` or `path`.')
    }
    if (
      args.from !== undefined &&
      args.to !== undefined &&
      args.to <= args.from
    ) {
      return errorResult('audio: `to` must be after `from`.')
    }
    return transcribeAudio(ctx, args, startCallBudget(ctx))
  },
})
