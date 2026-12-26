/**
 * Finds a quiet moment in live sound, so that a long dictation can be cut
 * there without cutting a word.
 *
 * "Quiet" is measured against the quietest sound of the last half minute, so
 * it works in a noisy room too. The longer the search takes, the shorter and
 * the less quiet a pause may be: at first only a clear pause will do, in the
 * end the gap between two words.
 */

const BLOCK_SECONDS = 0.05
/** How much sound the quietest moment is taken from. */
const MEMORY_BLOCKS = 30 / BLOCK_SECONDS
/** Below this a room counts as silent; keeps digital silence from being 0. */
const LOWEST_FLOOR = 0.0005
/** The search relaxes from `strict` to `loose` over this time. */
const RELAX_SECONDS = 600
const strict = { pauseSeconds: 0.5, timesFloor: 2 }
const loose = { pauseSeconds: 0.1, timesFloor: 8 }

export class QuietSpotFinder {
  private readonly levels: number[] = []
  private heardBlocks = 0
  private quietBlocks = 0
  private sum = 0
  private count = 0

  /** Adds the next samples; true when the sound has just been quiet. */
  push(samples: Float32Array, sampleRate: number): boolean {
    const blockSize = Math.round(sampleRate * BLOCK_SECONDS)
    for (const sample of samples) {
      this.sum += sample * sample
      if (++this.count === blockSize) this.endBlock()
    }
    return this.isQuiet()
  }

  /** Some sound was missed, so the pause has to be heard again. */
  missed(): void {
    this.quietBlocks = 0
    this.sum = 0
    this.count = 0
  }

  private endBlock(): void {
    const level = Math.sqrt(this.sum / this.count)
    this.sum = 0
    this.count = 0
    this.heardBlocks++
    this.levels.push(level)
    if (this.levels.length > MEMORY_BLOCKS) this.levels.shift()
    const floor = Math.max(LOWEST_FLOOR, Math.min(...this.levels))
    const limit = floor * this.relaxed('timesFloor')
    this.quietBlocks = level <= limit ? this.quietBlocks + 1 : 0
  }

  private isQuiet(): boolean {
    return (
      this.heardBlocks >= MEMORY_BLOCKS &&
      this.quietBlocks * BLOCK_SECONDS >= this.relaxed('pauseSeconds') - 1e-9
    )
  }

  private relaxed(key: keyof typeof strict): number {
    const searched = (this.heardBlocks - MEMORY_BLOCKS) * BLOCK_SECONDS
    const progress = Math.min(1, Math.max(0, searched / RELAX_SECONDS))
    return strict[key] + (loose[key] - strict[key]) * progress
  }
}

/** Chromium's reader for a live track; not in TypeScript's DOM types. */
type TrackProcessor = new (init: {
  track: MediaStreamTrack
  maxBufferSize?: number
}) => { readable: ReadableStream<AudioData> }

/**
 * How long the old and the new piece both record. A recorder loses up to 60 ms
 * when it is stopped; this is enough for that and too short for a word.
 */
const OVERLAP_US = 100_000

/** Missing sound shorter than this cannot hide a word. */
const MAX_GAP_US = 40_000

/**
 * Calls `startNext` at a quiet moment of `track`, at the earliest after half a
 * minute of listening, and resolves when the piece before can be stopped. That
 * is measured in sound, because timers are late in a hidden page. Resolves
 * without a call when no moment comes: aborted, the track ended, or this
 * browser cannot read a track.
 */
export async function cutAtQuietSpot(
  track: MediaStreamTrack,
  signal: AbortSignal,
  startNext: () => void,
): Promise<void> {
  const Processor = (
    globalThis as { MediaStreamTrackProcessor?: TrackProcessor }
  ).MediaStreamTrackProcessor
  if (!Processor || signal.aborted) return
  // One waiting buffer: after a hiccup the newest sound counts, not old sound.
  const reader = new Processor({ track, maxBufferSize: 1 }).readable.getReader()
  const stop = () => void reader.cancel().catch(() => {})
  signal.addEventListener('abort', stop, { once: true })
  const finder = new QuietSpotFinder()
  let expected: number | null = null
  let startedAt: number | null = null
  try {
    for (;;) {
      const { value: data, done } = await reader.read()
      if (done || signal.aborted) {
        data?.close()
        return
      }
      if (startedAt !== null) {
        const heard = data.timestamp - startedAt
        data.close()
        if (heard >= OVERLAP_US) return
        continue
      }
      if (expected !== null && data.timestamp - expected > MAX_GAP_US) {
        finder.missed()
      }
      expected = data.timestamp + data.duration
      const samples = new Float32Array(data.numberOfFrames)
      const { sampleRate } = data
      try {
        data.copyTo(samples, { planeIndex: 0, format: 'f32-planar' })
      } finally {
        data.close()
      }
      if (finder.push(samples, sampleRate)) {
        startNext()
        startedAt = expected
      }
    }
  } catch {
    // The track went away; the recording ends as it is.
  } finally {
    signal.removeEventListener('abort', stop)
    stop()
  }
}
