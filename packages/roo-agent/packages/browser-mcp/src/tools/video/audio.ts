/**
 * Audio side of the `video` tool's transcript: the speech-to-text seam, WAV
 * packaging, and cutting PCM into segments at quiet moments.
 *
 *   page PCM (16 kHz mono int16, from decode or recording)
 *        -> segmentPcm: ~30 s pieces cut where the audio is quietest
 *        -> encodeWav -> VideoSpeechTranscriber (on-device engine, server-side)
 *        -> one timestamped transcript line per segment
 *
 * The on-device engines live in the server (apps/server lib/transcription),
 * which this package cannot import. The server installs its transcriber here
 * at start-up; without one (unit tests, a bare MCP host) the audio route
 * reports that speech recognition is unavailable instead of guessing.
 */

/** When a word was said, in seconds from the start of the audio handed over. */
export interface SpokenWord {
  text: string
  start: number
  end: number
  confidence?: number
}

export type VideoSpeechTranscriber = (input: {
  /** A 16 kHz mono 16-bit WAV file. */
  audio: Uint8Array
  mediaType: 'audio/wav'
  /** BCP 47 language of the speech; undefined uses the system language. */
  language?: string
  /** Ask for per-word timings; engines without them return none. */
  words?: boolean
  signal?: AbortSignal
}) => Promise<{
  text: string
  engine?: string
  locale?: string | null
  words?: SpokenWord[]
}>

let installed: VideoSpeechTranscriber | undefined

/** Called by the server with its on-device engine; undefined uninstalls. */
export function setVideoSpeechTranscriber(
  transcriber: VideoSpeechTranscriber | undefined,
): void {
  installed = transcriber
}

export function videoSpeechTranscriber(): VideoSpeechTranscriber | undefined {
  return installed
}

/** RIFF/WAVE container around 16-bit PCM (interleaved when stereo). */
export function encodeWav(
  pcm: Int16Array,
  sampleRate: number,
  channels: 1 | 2 = 1,
): Uint8Array {
  const bytes = new Uint8Array(44 + pcm.length * 2)
  const view = new DataView(bytes.buffer)
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) {
      view.setUint8(offset + i, text.charCodeAt(i))
    }
  }
  ascii(0, 'RIFF')
  view.setUint32(4, 36 + pcm.length * 2, true)
  ascii(8, 'WAVE')
  ascii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, channels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2 * channels, true)
  view.setUint16(32, 2 * channels, true)
  view.setUint16(34, 16, true)
  ascii(36, 'data')
  view.setUint32(40, pcm.length * 2, true)
  for (let i = 0; i < pcm.length; i++) {
    view.setInt16(44 + i * 2, pcm[i] as number, true)
  }
  return bytes
}

export interface PcmSegment {
  start: number
  end: number
  /** Root-mean-square level, 0..1. */
  rms: number
}

/** Below this RMS a segment is treated as silence and not sent to the engine. */
export const SILENCE_RMS = 0.004

function rmsOf(pcm: Int16Array, start: number, end: number): number {
  let sum = 0
  for (let i = start; i < end; i++) {
    const s = (pcm[i] as number) / 32768
    sum += s * s
  }
  return end > start ? Math.sqrt(sum / (end - start)) : 0
}

/** Loudest 100 ms slice of a stretch of PCM, so one short sentence is not lost in a long silence. */
export function loudestRms(
  pcm: Int16Array,
  start: number,
  end: number,
  sampleRate: number,
  windowMs = 100,
): number {
  const window = Math.max(1, Math.round((sampleRate * windowMs) / 1000))
  let max = 0
  for (let at = start; at < end; at += window) {
    const level = rmsOf(pcm, at, Math.min(end, at + window))
    if (level > max) max = level
  }
  return max
}

/**
 * Splits PCM into segments of about `target` samples, each cut at the
 * quietest 100 ms window within ±25% of the target so words are not split
 * across two recognitions. A short remainder joins the last segment.
 */
export function segmentPcm(
  pcm: Int16Array,
  sampleRate: number,
  target: number,
): PcmSegment[] {
  const segments: PcmSegment[] = []
  const window = Math.max(1, Math.round(sampleRate / 10))
  let start = 0
  while (start < pcm.length) {
    const remaining = pcm.length - start
    let end = pcm.length
    if (remaining > target * 1.3) {
      const lo = start + Math.floor(target * 0.75)
      const hi = Math.min(pcm.length - window, start + Math.ceil(target * 1.25))
      // The quietest run of windows; cut in its middle.
      let runStart = start + target
      let runEnd = runStart
      let bestLevel = Number.POSITIVE_INFINITY
      for (let at = lo; at <= hi; at += window) {
        const level = rmsOf(pcm, at, at + window)
        if (level < bestLevel) {
          bestLevel = level
          runStart = at
          runEnd = at + window
        } else if (level === bestLevel && at === runEnd) {
          runEnd = at + window
        }
      }
      end = Math.round((runStart + runEnd) / 2)
    }
    segments.push({ start, end, rms: rmsOf(pcm, start, end) })
    start = end
  }
  return segments
}

/**
 * Maps a PCM sample offset to a time in the video. Decoded audio is linear
 * from `from`; recorded audio carries the element's time per buffer
 * (`marks`), so stalls and speed-ups stay aligned with the video.
 */
export function pcmTimeline(input: {
  from: number
  sampleRate: number
  speed: number
  marks?: [number, number][]
}): (sample: number) => number {
  const { from, sampleRate, speed, marks } = input
  if (!marks || marks.length === 0) {
    return (sample) => from + (sample / sampleRate) * speed
  }
  return (sample) => {
    // Binary search for the buffer holding `sample`.
    let lo = 0
    let hi = marks.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if ((marks[mid] as [number, number])[0] <= sample) lo = mid
      else hi = mid - 1
    }
    const [offset, timeAtArrival] = marks[lo] as [number, number]
    const next = marks[lo + 1]
    const length = next ? next[0] - offset : Math.round(sampleRate / 4)
    // The element's time was read when the buffer arrived, i.e. at its end.
    const bufferStart = timeAtArrival - (length / sampleRate) * speed
    return Math.max(0, bufferStart + ((sample - offset) / sampleRate) * speed)
  }
}
