import { randomUUID } from 'node:crypto'
import { chmod, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { makeTemporaryFolder } from '@roo/shared/private-folder'
import { Jimp } from 'jimp'
import { getToolOutputDir, TOOL_OUTPUT_FILE_MODE } from '../../tool-output-dir'
import type { CallBudget } from '../call-budget'
import {
  abortable,
  abortableDelay,
  type ToolContext,
  throwIfAborted,
} from '../framework'
import {
  recordBrowserOutputFile,
  writeTempToolOutputBinaryFile,
  writeTempToolOutputFile,
} from '../output-file'
import { encodeWav } from './audio'
import { clock } from './captions'
import { FrameGrabber } from './frames'
import { encodeGif, type GifFrame } from './gif'
import {
  durationOf,
  evalPage,
  type MediaItem,
  readPlaybackState,
  restorePlaybackState,
} from './media'
import { audioConverter } from './native'
import {
  type ClipStartResult,
  type ClipStatus,
  type ClipStopResult,
  clipStatusExpression,
  pullClipExpression,
  releaseClipExpression,
  startClipExpression,
  stopClipExpression,
} from './page-scripts'
import { captureMediaAudio, type DrivePlayer } from './transcript'

/**
 * Files cut from a video, without ffmpeg:
 *
 *   clip   WebM recorded with MediaRecorder from the element's captureStream()
 *          while it plays (muted) at normal speed: real time
 *   gif    frames copied through a canvas at `fps`, encoded in-house (gif.ts)
 *   audio  WAV from decoded (direct files) or recorded (streams) PCM, and M4A
 *          through the on-device converter (AVFoundation) when installed
 */

export const EXPORT_LIMITS = {
  /** Longest clip recorded per call (it takes real time). */
  MAX_CLIP_SECONDS: 300,
  CLIP_POLL_MS: 500,
  CLIP_STALL_MS: 15_000,
  /** Bytes pulled from the page per evaluate (~4 MB base64). */
  PULL_BYTES: 3 * 1024 * 1024,
  MAX_GIF_FRAMES: 150,
  MAX_GIF_SECONDS: 30,
  /** Longest audio saved per call. */
  MAX_AUDIO_SECONDS: 30 * 60,
  AUDIO_RATE: 48_000,
} as const

export interface ClipOutcome {
  path: string
  bytes: number
  mimeType: string
  from: number
  /** Media time the recording reached. */
  reached: number
  notes: string[]
}

async function pullClip(
  session: ProtocolApi,
  bytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const out = new Uint8Array(bytes)
  try {
    for (let start = 0; start < bytes; start += EXPORT_LIMITS.PULL_BYTES) {
      throwIfAborted(signal)
      const count = Math.min(EXPORT_LIMITS.PULL_BYTES, bytes - start)
      const base64 = await evalPage<string | null>(
        session,
        pullClipExpression(start, count),
      )
      if (!base64) throw new Error('the recorded clip is gone from the page')
      out.set(Buffer.from(base64, 'base64'), start)
    }
  } finally {
    await evalPage(session, releaseClipExpression()).catch(() => {})
  }
  return out
}

/** Records [from, to) of the element to a WebM file (real time). */
export async function recordClip(input: {
  ctx: ToolContext
  drive: DrivePlayer
  item: MediaItem
  from: number
  to: number
  audioOnly: boolean
  budget: CallBudget
}): Promise<ClipOutcome> {
  const { ctx, from, budget } = input
  const notes: string[] = []
  const duration = durationOf(input.item)
  if (duration !== null && from >= duration) {
    throw new Error(
      `The media is ${clock(duration)} long, so a clip cannot start at ${clock(from)} (past its end).`,
    )
  }
  let to = Math.min(input.to, from + EXPORT_LIMITS.MAX_CLIP_SECONDS)
  const limitedByMax = to < input.to - 0.5
  if (duration !== null) {
    const before = to
    to = Math.min(to, duration)
    if (to < before - 0.5 && !limitedByMax) {
      notes.push(
        `The media ends at ${clock(duration)}; recorded to ${clock(to)}.`,
      )
    }
  }
  if (limitedByMax) {
    notes.push(
      `Clips are at most ${EXPORT_LIMITS.MAX_CLIP_SECONDS / 60} minutes per call (recording takes real time); recorded to ${clock(to)}.`,
    )
  }
  const remaining = budget.remainingMs()
  if (remaining !== undefined && (to - from) * 1000 > remaining * 0.7) {
    to = from + Math.max(3, (remaining * 0.7) / 1000)
    notes.push(
      `Recording takes real time; this call can wait about ${Math.round((remaining * 0.7) / 1000)} s, so the clip stops at ${clock(to)}.`,
    )
  }
  const { session, item } = await input.drive()
  throwIfAborted(ctx.signal)
  let started: ClipStartResult | undefined
  let reached = from
  let stopped: ClipStopResult = { bytes: 0, mimeType: '', restored: false }
  try {
    started = await abortable(
      evalPage<ClipStartResult>(
        session,
        startClipExpression({
          index: item.index,
          from,
          to,
          audioOnly: input.audioOnly,
          videoBitsPerSecond: 2_500_000,
        }),
        { userGesture: true },
      ),
      ctx.signal,
    )
    if (!started.ok) throw new Error(`cannot record a clip: ${started.error}`)
    let lastTime = -1
    let lastMove = Date.now()
    for (;;) {
      await abortableDelay(EXPORT_LIMITS.CLIP_POLL_MS, ctx.signal)
      const status = await evalPage<ClipStatus>(session, clipStatusExpression())
      if (!status.running) {
        notes.push('The recording was interrupted (the page reloaded).')
        break
      }
      reached = Math.max(reached, status.time)
      if (status.error) {
        notes.push(`The recorder reported: ${status.error}`)
        break
      }
      if (status.ended || status.time >= to) break
      if (status.time !== lastTime) {
        lastTime = status.time
        lastMove = Date.now()
      } else if (Date.now() - lastMove > EXPORT_LIMITS.CLIP_STALL_MS) {
        notes.push(
          `Playback ${status.paused ? 'was paused' : 'stalled'} at ${clock(status.time)}; the clip stops there.`,
        )
        break
      }
    }
  } finally {
    // As in recordAudio: a failed start and a Stop leave the rest to the page.
    if (started?.ok !== false) {
      const stopping = evalPage<ClipStopResult>(session, stopClipExpression(), {
        userGesture: true,
      }).catch(() => stopped)
      if (!ctx.signal?.aborted) stopped = await stopping
    }
  }
  if (stopped.bytes === 0) {
    throw new Error(
      `the recorder produced no data${stopped.error ? ` (${stopped.error})` : ''}; the media may be cross-origin or DRM-protected.`,
    )
  }
  const bytes = await pullClip(session, stopped.bytes, ctx.signal)
  const path = await writeTempToolOutputBinaryFile({
    toolName: input.audioOnly ? 'video-audio-clip' : 'video-clip',
    extension: 'webm',
    content: bytes,
    forUser: true,
  })
  notes.push(
    'MediaRecorder WebM files carry no duration header, so some players show the length only after playing it through.',
  )
  return {
    path,
    bytes: bytes.length,
    mimeType: stopped.mimeType || started.mimeType || 'video/webm',
    from,
    reached: Math.min(reached, to),
    notes,
  }
}

export interface GifOutcome {
  path: string
  bytes: number
  frames: number
  width: number
  height: number
  fps: number
  from: number
  to: number
  notes: string[]
}

/** Grabs frames of [from, to) at `fps` and encodes an animated GIF. */
export async function makeGif(input: {
  ctx: ToolContext
  session: ProtocolApi
  item: MediaItem
  from: number
  to: number
  fps: number
  width: number
  budget: CallBudget
}): Promise<GifOutcome> {
  const { ctx, session, item, budget } = input
  const notes: string[] = []
  if (item.tag === 'audio')
    throw new Error('this is an audio element; it has no picture.')
  const duration = durationOf(item)
  if (duration !== null && input.from >= duration) {
    throw new Error(
      `The media is ${clock(duration)} long, so a GIF cannot start at ${clock(input.from)} (past its end).`,
    )
  }
  let to = Math.min(input.to, input.from + EXPORT_LIMITS.MAX_GIF_SECONDS)
  const limitedByMax = to < input.to - 0.5
  if (duration !== null) {
    const before = to
    to = Math.min(to, duration)
    if (to < before - 0.5 && !limitedByMax) {
      notes.push(
        `The media ends at ${clock(duration)}; the GIF ends at ${clock(to)}.`,
      )
    }
  }
  let fps = input.fps
  if ((to - input.from) * fps > EXPORT_LIMITS.MAX_GIF_FRAMES) {
    fps = Math.max(
      1,
      Math.floor(EXPORT_LIMITS.MAX_GIF_FRAMES / (to - input.from)),
    )
    notes.push(
      `Lowered to ${fps} frames per second to stay within ${EXPORT_LIMITS.MAX_GIF_FRAMES} frames.`,
    )
  }
  if (limitedByMax) {
    notes.push(
      `GIFs cover at most ${EXPORT_LIMITS.MAX_GIF_SECONDS} s; this one ends at ${clock(to)}.`,
    )
  }
  const times: number[] = []
  for (let t = input.from; t < to - 1e-6; t += 1 / fps) times.push(t)
  if (times.length === 0) times.push(input.from)
  const grabber = new FrameGrabber(session, item.index, notes, {
    maxEdge: input.width,
    quality: 0.92,
  })
  const original = await readPlaybackState(session, item.index)
  const frames: GifFrame[] = []
  let width = 0
  let height = 0
  try {
    for (const time of times) {
      throwIfAborted(ctx.signal)
      if (budget.expired()) {
        notes.push(`Stopped at ${clock(time)} to stay within this call's time.`)
        break
      }
      const got = await grabber.grab(time, true)
      if (!got.bytes) continue
      const image = await Jimp.read(Buffer.from(got.bytes))
      if (!width) {
        width = image.bitmap.width
        height = image.bitmap.height
      } else if (
        image.bitmap.width !== width ||
        image.bitmap.height !== height
      ) {
        image.resize({ w: width, h: height })
      }
      frames.push({
        rgba: new Uint8Array(image.bitmap.data),
        delayMs: 1000 / fps,
      })
    }
  } finally {
    await restorePlaybackState(session, item.index, original).catch(() => {})
  }
  if (frames.length === 0)
    throw new Error('no frames could be captured for the GIF.')
  const gif = encodeGif(frames, width, height)
  const path = await writeTempToolOutputBinaryFile({
    toolName: 'video-gif',
    extension: 'gif',
    content: gif,
    forUser: true,
  })
  return {
    path,
    bytes: gif.length,
    frames: frames.length,
    width,
    height,
    fps,
    from: input.from,
    to,
    notes,
  }
}

export interface AudioExportOutcome {
  path: string
  format: 'wav' | 'm4a'
  bytes: number
  from: number
  reached: number
  sampleRate: number
  channels: number
  method: string
  notes: string[]
}

/** Saves [from, to) of the element's audio as WAV, or M4A when the converter is installed. */
export async function saveAudio(input: {
  ctx: ToolContext
  session: ProtocolApi
  item: MediaItem
  drive: DrivePlayer
  from: number
  to: number | null
  format: 'wav' | 'm4a'
  budget: CallBudget
}): Promise<AudioExportOutcome> {
  const { ctx, item, from, budget } = input
  const notes: string[] = []
  const duration = durationOf(item)
  const wantedTo = input.to ?? duration
  const to =
    wantedTo === null
      ? from + EXPORT_LIMITS.MAX_AUDIO_SECONDS
      : Math.min(wantedTo, from + EXPORT_LIMITS.MAX_AUDIO_SECONDS)
  const captured = await captureMediaAudio({
    ctx,
    session: input.session,
    item,
    drive: input.drive,
    from,
    to,
    // Recording an export must keep the sound as it is: normal speed.
    speed: 1,
    budget,
    notes,
    format: { sampleRate: EXPORT_LIMITS.AUDIO_RATE, channels: 2 },
    maxDecodeSeconds: EXPORT_LIMITS.MAX_AUDIO_SECONDS,
  })
  if (captured.pcm.length === 0) throw new Error('no audio was captured.')
  const wav = encodeWav(captured.pcm, captured.sampleRate, captured.channels)
  const reached = Math.min(captured.reached, to)
  let format = input.format
  if (format === 'm4a' && !audioConverter()) {
    notes.push(
      'M4A needs Roo’s on-device audio helper, which is not available here; saved WAV instead.',
    )
    format = 'wav'
  }
  if (format === 'wav') {
    const path = await writeTempToolOutputBinaryFile({
      toolName: 'video-audio',
      extension: 'wav',
      content: wav,
      forUser: true,
    })
    return {
      path,
      format,
      bytes: wav.length,
      from,
      reached,
      sampleRate: captured.sampleRate,
      channels: captured.channels,
      method: captured.method,
      notes,
    }
  }
  const convert = audioConverter()
  if (!convert) throw new Error('unreachable')
  const dir = await makeTemporaryFolder('audio')
  try {
    const source = join(dir, 'audio.wav')
    await writeFile(source, wav, { mode: 0o600 })
    const outputDir = await getToolOutputDir()
    const output = join(
      outputDir,
      `video-audio-${Date.now()}-${randomUUID()}.m4a`,
    )
    const result = await convert({
      input: source,
      output,
      format: 'm4a',
      signal: ctx.signal,
    })
    await chmod(result.path, TOOL_OUTPUT_FILE_MODE)
    recordBrowserOutputFile(result.path)
    return {
      path: result.path,
      format: 'm4a',
      bytes: result.bytes,
      from,
      reached,
      sampleRate: result.sampleRate,
      channels: result.channels,
      method: captured.method,
      notes,
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** Saves a JSON document next to the other tool output. */
export function saveJson(toolName: string, value: unknown): Promise<string> {
  return writeTempToolOutputFile({
    toolName,
    extension: 'json',
    content: JSON.stringify(value, null, 1),
  })
}
