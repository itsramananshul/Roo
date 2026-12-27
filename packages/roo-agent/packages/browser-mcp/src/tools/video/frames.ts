import { chromeClip, pageZoom } from '@roo/browser-core/core/page-clip'
import {
  captureInTime,
  runExclusiveScreenshotCapture,
} from '@roo/browser-core/core/screenshot-queue'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { Jimp } from 'jimp'
import type { CallBudget } from '../call-budget'
import { abortableDelay, throwIfAborted } from '../framework'
import { writeTempToolOutputBinaryFile } from '../output-file'
import { clock } from './captions'
import {
  durationOf,
  evalPage,
  type MediaItem,
  readPlaybackState,
  restorePlaybackState,
} from './media'
import {
  elementBoxExpression,
  type FrameGrab,
  grabFrameExpression,
  setControlsExpression,
} from './page-scripts'

/**
 * `video` frames: stills from across a video, saved as JPEG files.
 *
 *   plan times (count / interval / at, optionally scene changes only)
 *   for each time: seek the element, wait for `seeked` and a decoded frame
 *     -> canvas copy of the frame (no controls, native resolution)
 *     -> or, when the media is cross-origin (canvas tainted), a CDP capture
 *        of the element's box on screen
 *   save files, inline a few small copies, put playback back as it was.
 *
 * Seeking a paused element decodes the frame in a background tab too; only
 * requestVideoFrameCallback stalls there, so it is never required.
 */

export const FRAME_LIMITS = {
  MAX_FRAMES: 60,
  DEFAULT_COUNT: 8,
  /** Times sampled when looking for scene changes. */
  MAX_CANDIDATES: 240,
  /** Long edge of saved frames, in pixels. */
  FILE_EDGE: 1280,
  /** Long edge of frames shown inline in the result. */
  INLINE_EDGE: 480,
  INLINE_MAX: 4,
  FILE_QUALITY: 0.85,
  /** Mean luma difference (0-255) on the 16x9 grid that counts as a new scene. */
  SCENE_THRESHOLD: 12,
} as const

export interface FramePlanInput {
  duration: number
  from?: number
  to?: number
  count?: number
  interval?: number
  at?: number[]
}

/** Keeps a time inside the playable range, off the very first and last frame. */
function clampTime(time: number, duration: number): number {
  const edge = Math.min(0.05, duration / 10)
  return Math.min(Math.max(time, edge), Math.max(edge, duration - edge))
}

/**
 * Times to capture, in seconds: explicit `at`; every `interval` seconds; or
 * `count` frames at the middles of equal slices of [from, to].
 */
export function planFrameTimes(input: FramePlanInput): number[] {
  const { duration } = input
  const from = Math.max(0, Math.min(input.from ?? 0, duration))
  const to = Math.max(from, Math.min(input.to ?? duration, duration))
  const span = to - from
  let times: number[]
  if (input.at && input.at.length > 0) {
    times = input.at.filter((t) => t >= 0 && t <= duration)
  } else if (input.interval !== undefined && input.interval > 0) {
    times = []
    for (let t = from; t < to + 1e-6; t += input.interval) times.push(t)
  } else {
    const count = Math.max(1, input.count ?? FRAME_LIMITS.DEFAULT_COUNT)
    times = Array.from(
      { length: count },
      (_, i) => from + ((i + 0.5) * span) / count,
    )
  }
  const unique = [
    ...new Set(times.map((t) => Math.round(clampTime(t, duration) * 1000))),
  ]
  return unique.sort((a, b) => a - b).map((ms) => ms / 1000)
}

/** Candidate times for scene detection: a sample every `step` seconds. */
export function sceneCandidateTimes(input: {
  duration: number
  from?: number
  to?: number
  interval?: number
}): number[] {
  const from = Math.max(0, input.from ?? 0)
  const to = Math.min(input.duration, input.to ?? input.duration)
  const span = Math.max(0, to - from)
  const step = Math.max(
    input.interval ?? 1,
    span / FRAME_LIMITS.MAX_CANDIDATES,
    0.25,
  )
  return planFrameTimes({ duration: input.duration, from, to, interval: step })
}

/** Share of grid cells whose luma moved by more than `delta` (0..1). */
export function changedShare(a: number[], b: number[], delta = 24): number {
  const n = Math.min(a.length, b.length)
  if (n === 0) return 1
  let changed = 0
  for (let i = 0; i < n; i++) {
    if (Math.abs((a[i] as number) - (b[i] as number)) > delta) changed++
  }
  return changed / n
}

/** Mean absolute luma difference between two signatures of the same grid. */
export function signatureDistance(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length)
  if (n === 0) return Number.POSITIVE_INFINITY
  let sum = 0
  for (let i = 0; i < n; i++)
    sum += Math.abs((a[i] as number) - (b[i] as number))
  return sum / n
}

/** A frame that is (almost) all black: what DRM-protected video gives. */
export function isBlackSignature(signature: number[]): boolean {
  if (signature.length === 0) return false
  let max = 0
  let sum = 0
  for (const value of signature) {
    sum += value
    if (value > max) max = value
  }
  return sum / signature.length < 12 && max < 40
}

async function signatureOfImage(
  bytes: Uint8Array,
  grid: { width: number; height: number } = { width: 16, height: 9 },
): Promise<number[]> {
  const image = await Jimp.read(Buffer.from(bytes))
  image.resize({ w: grid.width, h: grid.height })
  const data = image.bitmap.data
  const out: number[] = []
  for (let i = 0; i < data.length; i += 4) {
    out.push(
      Math.round(
        0.299 * (data[i] as number) +
          0.587 * (data[i + 1] as number) +
          0.114 * (data[i + 2] as number),
      ),
    )
  }
  return out
}

/** Re-encodes a JPEG so its long edge is at most `edge` pixels. */
export async function shrinkJpeg(
  bytes: Uint8Array,
  edge: number,
  quality: number,
): Promise<{ bytes: Uint8Array; width: number; height: number }> {
  const image = await Jimp.read(Buffer.from(bytes))
  const { width, height } = image.bitmap
  const scale = Math.min(1, edge / Math.max(width, height))
  if (scale < 1) {
    image.resize({
      w: Math.max(1, Math.round(width * scale)),
      h: Math.max(1, Math.round(height * scale)),
    })
  }
  const out = await image.getBuffer('image/jpeg', { quality })
  return {
    bytes: new Uint8Array(out),
    width: image.bitmap.width,
    height: image.bitmap.height,
  }
}

interface Box {
  x: number
  y: number
  width: number
  height: number
  scrollX: number
  scrollY: number
  viewportWidth: number
  viewportHeight: number
}

/** Wait after a seek before a screen capture, for the page to repaint. */
const SCREEN_SETTLE_MS = 350

/** Captures the element's box from the rendered page (page overlays included). */
async function captureScreenBox(
  session: ProtocolApi,
  index: number,
): Promise<Uint8Array> {
  const box = await evalPage<Box>(session, elementBoxExpression(index))
  if (box.width < 2 || box.height < 2) {
    throw new Error('the video has no size on the page (it is hidden)')
  }
  const inView =
    box.x >= 0 &&
    box.y >= 0 &&
    box.x + box.width <= box.viewportWidth &&
    box.y + box.height <= box.viewportHeight
  const scale = Math.min(
    1,
    FRAME_LIMITS.FILE_EDGE / Math.max(box.width, box.height),
  )
  const hadControls = await evalPage<boolean>(
    session,
    setControlsExpression(index, false),
  )
  try {
    // Let the seek's loading spinner and the removed controls repaint away.
    await abortableDelay(SCREEN_SETTLE_MS)
    const shot = await runExclusiveScreenshotCapture(session, async () =>
      captureInTime(session, {
        format: 'jpeg',
        quality: 85,
        fromSurface: true,
        captureBeyondViewport: !inView,
        clip: chromeClip({
          x: box.x + box.scrollX,
          y: box.y + box.scrollY,
          width: box.width,
          height: box.height,
          scale,
          zoom: pageZoom(await session.Page.getLayoutMetrics()),
        }),
      }),
    )
    return new Uint8Array(Buffer.from(shot.data, 'base64'))
  } finally {
    if (hadControls) {
      await evalPage(session, setControlsExpression(index, true)).catch(
        () => {},
      )
    }
  }
}

export interface SavedFrame {
  time: number
  path: string
  width: number
  height: number
  /** canvas: the decoded frame itself; screen: a capture of the page. */
  method: 'canvas' | 'screen'
  black: boolean
}

export interface FramesOutcome {
  frames: SavedFrame[]
  inline: { time: number; data: string }[]
  notes: string[]
  /** Planned times not reached before the call budget ran out. */
  remaining: number[]
}

export interface FramesOptions {
  from?: number
  to?: number
  count?: number
  interval?: number
  at?: number[]
  changesOnly?: boolean
  inline?: number
}

/** The capture times for a call, and the most frames to keep. */
function planCapture(
  item: MediaItem,
  options: FramesOptions,
  notes: string[],
): { plan: (number | null)[]; maxFrames: number } {
  const duration = durationOf(item)
  const maxFrames = Math.min(
    FRAME_LIMITS.MAX_FRAMES,
    options.count ?? FRAME_LIMITS.MAX_FRAMES,
  )
  if (duration === null || !Number.isFinite(duration)) {
    notes.push(
      'This is a live stream with no seekable timeline: captured the current frame only.',
    )
    return { plan: [null], maxFrames: 1 }
  }
  if (options.changesOnly) {
    const plan = sceneCandidateTimes({
      duration,
      from: options.from,
      to: options.to,
      interval: options.interval,
    })
    return { plan, maxFrames }
  }
  const plan = planFrameTimes({ duration, ...options })
  if (plan.length > maxFrames) {
    notes.push(
      `Asked for ${plan.length} frames; captured the first ${maxFrames} (the limit per call). Continue with from=${(plan[maxFrames] as number).toFixed(1)}.`,
    )
    return { plan: plan.slice(0, maxFrames), maxFrames }
  }
  return { plan, maxFrames }
}

export interface Grabbed {
  time: number
  signature?: number[]
  /** JPEG at file size, when an image was asked for. */
  bytes?: Uint8Array
  width: number
  height: number
}

const TAINTED_NOTE =
  'The video comes from another site without CORS, so the page cannot copy its frames; frames were captured from the screen and may include overlays or captions drawn by the page.'

/**
 * Grabs frames from one element: from its canvas copy while that is readable,
 * from the screen once the media turns out to be cross-origin (tainted).
 */
export class FrameGrabber {
  screen = false

  constructor(
    private readonly session: ProtocolApi,
    private readonly index: number,
    private readonly notes: string[],
    private readonly options: {
      grid?: { width: number; height: number }
      maxEdge?: number
      quality?: number
    } = {},
  ) {}

  /** Seeks to `time` (null: stay) and reads the frame, with the image if asked. */
  async grab(time: number | null, image: boolean): Promise<Grabbed> {
    const maxEdge = this.options.maxEdge ?? FRAME_LIMITS.FILE_EDGE
    const grab = await evalPage<FrameGrab>(
      this.session,
      grabFrameExpression({
        index: this.index,
        time,
        image: image && !this.screen,
        maxEdge,
        quality: this.options.quality ?? FRAME_LIMITS.FILE_QUALITY,
        ...(this.options.grid && { grid: this.options.grid }),
      }),
    )
    if (grab.seeked === false) {
      throw new Error(
        `the video did not reach ${clock(time ?? grab.time)} (that part is not loaded), so no frame was taken from it.`,
      )
    }
    if (grab.error) throw new Error(grab.error)
    if (grab.tainted && !this.screen) {
      this.screen = true
      this.notes.push(TAINTED_NOTE)
    }
    if (this.screen) {
      const shot = await captureScreenBox(this.session, this.index)
      const sized = await shrinkJpeg(shot, maxEdge, 85)
      return {
        time: grab.time,
        signature: await signatureOfImage(sized.bytes, this.options.grid),
        bytes: sized.bytes,
        width: sized.width,
        height: sized.height,
      }
    }
    return {
      time: grab.time,
      signature: grab.signature,
      bytes: grab.jpeg
        ? new Uint8Array(Buffer.from(grab.jpeg, 'base64'))
        : undefined,
      width: grab.width ?? 0,
      height: grab.height ?? 0,
    }
  }
}

/** Small copies of up to `count` frames spread across the result. */
async function inlineCopies(
  frames: SavedFrame[],
  saved: Map<SavedFrame, Uint8Array>,
  count: number,
): Promise<FramesOutcome['inline']> {
  const inline: FramesOutcome['inline'] = []
  for (let i = 0; i < count; i++) {
    const at =
      count === 1 ? 0 : Math.round((i * (frames.length - 1)) / (count - 1))
    const frame = frames[at]
    const file = frame ? saved.get(frame) : undefined
    if (!frame || !file || inline.some((entry) => entry.time === frame.time)) {
      continue
    }
    const small = await shrinkJpeg(file, FRAME_LIMITS.INLINE_EDGE, 70)
    inline.push({
      time: frame.time,
      data: Buffer.from(small.bytes).toString('base64'),
    })
  }
  return inline
}

/**
 * Captures frames from media element `item` and puts its playback back
 * (time, play/pause) whatever happens.
 */
export async function captureFrames(input: {
  session: ProtocolApi
  item: MediaItem
  options: FramesOptions
  budget: CallBudget
  signal?: AbortSignal
}): Promise<FramesOutcome> {
  const { session, item, options, budget, signal } = input
  const notes: string[] = []
  if (item.tag === 'audio') {
    throw new Error('this is an audio element; it has no picture.')
  }
  const { plan, maxFrames } = planCapture(item, options, notes)
  const grabber = new FrameGrabber(session, item.index, notes)
  const original = await readPlaybackState(session, item.index)
  const frames: SavedFrame[] = []
  // Saved bytes by frame, for the inline copies picked at the end.
  const saved = new Map<SavedFrame, Uint8Array>()
  const remaining: number[] = []
  let lastKept: number[] | undefined
  try {
    for (let i = 0; i < plan.length; i++) {
      throwIfAborted(signal)
      if (budget.expired() || frames.length >= maxFrames) {
        remaining.push(...(plan.slice(i).filter((t) => t !== null) as number[]))
        break
      }
      // Scene search first reads only the signature; the image is taken once
      // the frame turns out to be new.
      let got = await grabber.grab(
        plan[i] as number | null,
        !options.changesOnly,
      )
      if (options.changesOnly) {
        const same =
          lastKept &&
          got.signature &&
          signatureDistance(lastKept, got.signature) <
            FRAME_LIMITS.SCENE_THRESHOLD
        if (same) continue
        lastKept = got.signature
        if (!got.bytes) got = await grabber.grab(null, true)
      }
      if (!got.bytes) continue
      const frame: SavedFrame = {
        time: got.time,
        path: await writeTempToolOutputBinaryFile({
          toolName: 'video-frame',
          extension: 'jpg',
          content: got.bytes,
        }),
        width: got.width,
        height: got.height,
        method: grabber.screen ? 'screen' : 'canvas',
        black: got.signature ? isBlackSignature(got.signature) : false,
      }
      frames.push(frame)
      saved.set(frame, got.bytes)
    }
  } finally {
    const restored = await restorePlaybackState(
      session,
      item.index,
      original,
    ).catch(() => ({ resumed: false }))
    if (!original.paused && !restored.resumed) {
      notes.push(
        'The video was playing before; the browser did not let it resume, so it is paused now.',
      )
    }
  }

  if (frames.length > 0 && frames.every((frame) => frame.black)) {
    notes.push(
      item.drm
        ? 'Every frame is black: this video is DRM-protected (Encrypted Media Extensions), and the browser blanks protected video in captures. Its pictures cannot be captured.'
        : 'Every frame is black; the video may be DRM-protected or really black at these times.',
    )
  }
  if (remaining.length > 0) {
    notes.push(
      `Stopped before the call's time ran out; ${remaining.length} frame time(s) left, from ${clock(remaining[0] as number)}: call again with from=${(remaining[0] as number).toFixed(1)}.`,
    )
  }
  const inlineCount = Math.min(
    options.inline ?? FRAME_LIMITS.INLINE_MAX,
    FRAME_LIMITS.INLINE_MAX,
    frames.length,
  )
  const inline = await inlineCopies(frames, saved, inlineCount)
  return { frames, inline, notes, remaining }
}

export interface SignatureSample {
  /** Media time the frame shows. */
  time: number
  signature: number[]
}

/**
 * Seeks through `times` reading only each frame's luma signature on `grid`
 * (no image leaves the page), for slide and scene detection. Puts playback
 * back afterwards; stops at the call budget and returns the times left.
 */
export async function scanSignatures(input: {
  session: ProtocolApi
  item: MediaItem
  times: number[]
  grid: { width: number; height: number }
  budget: CallBudget
  signal?: AbortSignal
}): Promise<{
  samples: SignatureSample[]
  remaining: number[]
  notes: string[]
}> {
  const { session, item, times, grid, budget, signal } = input
  const notes: string[] = []
  if (item.tag === 'audio') {
    throw new Error('this is an audio element; it has no picture.')
  }
  const grabber = new FrameGrabber(session, item.index, notes, { grid })
  const original = await readPlaybackState(session, item.index)
  const samples: SignatureSample[] = []
  const remaining: number[] = []
  try {
    for (let i = 0; i < times.length; i++) {
      throwIfAborted(signal)
      if (budget.expired()) {
        remaining.push(...times.slice(i))
        break
      }
      const got = await grabber.grab(times[i] as number, false)
      if (got.signature) {
        samples.push({ time: got.time, signature: got.signature })
      }
    }
  } finally {
    await restorePlaybackState(session, item.index, original).catch(() => {})
  }
  return { samples, remaining, notes }
}
