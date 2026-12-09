/**
 * How a finished transcript lands in the composer: at the caret (replacing a
 * selection) when the composer has focus, otherwise appended, with exactly one
 * space separating it from neighbouring text.
 */

export interface Caret {
  start: number
  end: number
}

const CLOSING_PUNCTUATION = /^[,.;:!?)\]}]/

export function insertTranscript(
  current: string,
  transcript: string,
  caret?: Caret | null,
): { value: string; caret: number } {
  const text = transcript.replace(/\s+/g, ' ').trim()
  const start = clamp(caret?.start ?? current.length, current.length)
  const end = clamp(Math.max(caret?.end ?? start, start), current.length)
  if (!text) return { value: current, caret: end }

  const before = current.slice(0, start)
  const after = current.slice(end)
  const lead = before.length > 0 && !/\s$/.test(before) ? ' ' : ''
  const trail =
    after.length > 0 && !/^\s/.test(after) && !CLOSING_PUNCTUATION.test(after)
      ? ' '
      : ''
  const inserted = `${lead}${text}${trail}`
  return {
    value: `${before}${inserted}${after}`,
    caret: before.length + lead.length + text.length,
  }
}

function clamp(value: number, max: number): number {
  return Math.min(Math.max(0, value), max)
}

/** Seconds as `m:ss` for the recording timer. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}
