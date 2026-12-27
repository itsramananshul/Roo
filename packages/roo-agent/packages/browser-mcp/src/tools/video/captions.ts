/**
 * Transcript text for the `video` tool: caption-file parsing (WebVTT, SRT),
 * cue clean-up, and the timestamped line format every transcript source
 * (HTML5 text tracks, caption files, YouTube, speech recognition) ends in.
 */

/** A word and when it was said, in seconds of the video. */
export interface TimedWord {
  text: string
  start: number
  end: number
  confidence?: number
}

/** One stretch of speech with its start and end in seconds of the video. */
export interface TranscriptLine {
  start: number
  end: number
  text: string
  /** Per-word timings, when the speech engine gave them. */
  words?: TimedWord[]
  /** The text before translation, when the line was translated. */
  original?: string
}

/** Seconds of speech merged under one timestamp in the formatted transcript. */
const LINE_SECONDS = 15

/** 75 -> "01:15", 3725 -> "1:02:05". */
export function clock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const secs = total % 60
  const mm = String(minutes).padStart(2, '0')
  const ss = String(secs).padStart(2, '0')
  return hours ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`
}

function decodeEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) =>
      String.fromCodePoint(Number.parseInt(code, 16)),
    )
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

/** Cue markup (<v Speaker>, <c.class>, <i>, inline timestamps) to plain text. */
export function cleanCueText(text: string): string {
  return decodeEntities(
    text
      .replace(/<\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3}>/g, '')
      .replace(/<[^>]*>/g, ''),
  )
    .replace(/\s+/g, ' ')
    .trim()
}

function parseClock(value: string): number {
  const parts = value.trim().replace(',', '.').split(':').map(Number)
  if (parts.some((part) => !Number.isFinite(part))) return Number.NaN
  return parts.reduce((total, part) => total * 60 + part, 0)
}

const CUE_TIMING =
  /((?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3})\s*-->\s*((?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3})/

/**
 * Parses WebVTT or SRT. Both are blocks separated by blank lines whose timing
 * line is "start --> end"; anything without one (WEBVTT header, NOTE, STYLE,
 * SRT counters) is skipped.
 */
export function parseCaptionFile(body: string): TranscriptLine[] {
  const lines: TranscriptLine[] = []
  const blocks = body.replace(/\r\n?/g, '\n').split(/\n{2,}/)
  for (const block of blocks) {
    const rows = block.split('\n')
    const timingRow = rows.findIndex((row) => CUE_TIMING.test(row))
    if (timingRow < 0) continue
    const match = CUE_TIMING.exec(rows[timingRow] as string)
    if (!match) continue
    const start = parseClock(match[1] as string)
    const end = parseClock(match[2] as string)
    const text = cleanCueText(rows.slice(timingRow + 1).join(' '))
    if (Number.isFinite(start) && text) {
      lines.push({ start, end: Number.isFinite(end) ? end : start, text })
    }
  }
  return lines
}

/** True when the body looks like a caption file rather than an HTML page. */
export function looksLikeCaptionFile(body: string): boolean {
  const head = body.trimStart().slice(0, 2_000)
  return /^WEBVTT/.test(head) || CUE_TIMING.test(head)
}

/** "sprite.jpg#xywh=0,0,160,90": the picture a player shows on its time bar. */
const THUMBNAIL_CUE =
  /^\S+\.(?:jpe?g|png|webp|avif|gif|bmp)(?:[?#]\S*)?$|#xywh=(?:\w+:)?[\d.,]+$/i

/** True for a preview-thumbnail file: caption timings, but pictures as text. */
export function isThumbnailFile(cues: TranscriptLine[]): boolean {
  const pictures = cues.filter((cue) => THUMBNAIL_CUE.test(cue.text))
  return pictures.length > cues.length / 2
}

/**
 * Normalizes cues: sorted, cleaned, and with the repeats of "roll-up"
 * captions removed (auto captions often repeat the previous line as the
 * first line of the next cue).
 */
export function normalizeCues(cues: TranscriptLine[]): TranscriptLine[] {
  const sorted = cues
    .map((cue) => ({ ...cue, text: cleanCueText(cue.text) }))
    .filter((cue) => cue.text && Number.isFinite(cue.start))
    .sort((a, b) => a.start - b.start)
  const out: TranscriptLine[] = []
  // Full text of the previous cue as captioned, before its repeat was cut,
  // and the new part it added, which the next roll-up cue may start with.
  let previousText = ''
  let previousRest = ''
  for (const cue of sorted) {
    const previous = out[out.length - 1]
    const text = cue.text
    if (previous && text === previousText) {
      previous.end = Math.max(previous.end, cue.end)
      continue
    }
    if (previous) {
      const candidates = [previousText]
      // A single word may simply be said again at the start of the next cue;
      // only a multi-word tail looks like a roll-up line.
      if (previousRest !== previousText && /\s/.test(previousRest)) {
        candidates.push(previousRest)
      }
      const prefix = candidates
        .filter((candidate) => candidate && text.startsWith(candidate))
        .filter((candidate) => {
          const nextChar = text[candidate.length]
          return nextChar === undefined || !/[\p{L}\p{N}]/u.test(nextChar)
        })
        .sort((a, b) => b.length - a.length)[0]
      if (prefix) {
        const rest = text.slice(prefix.length).trim()
        previousText = text
        previousRest = rest
        if (rest) out.push({ ...cue, text: rest })
        else previous.end = Math.max(previous.end, cue.end)
        continue
      }
    }
    previousText = text
    previousRest = text
    out.push(cue)
  }
  return out
}

/** Keeps lines that overlap [from, to). */
export function clipLines(
  lines: TranscriptLine[],
  from: number,
  to: number | null,
): TranscriptLine[] {
  return lines.filter(
    (line) =>
      Math.max(line.end, line.start) >= from &&
      (to === null || line.start < to),
  )
}

/** Merges short cues into lines of about LINE_SECONDS, each with its start time. */
export function mergeLines(
  lines: TranscriptLine[],
  seconds = LINE_SECONDS,
): TranscriptLine[] {
  const merged: TranscriptLine[] = []
  let current: TranscriptLine | null = null
  for (const line of lines) {
    if (current && line.start - current.start < seconds) {
      current.text = `${current.text} ${line.text}`
      current.end = Math.max(current.end, line.end)
      continue
    }
    if (current) merged.push(current)
    current = { ...line }
  }
  if (current) merged.push(current)
  return merged
}

/** A silence at least this long starts a new line. */
const LINE_PAUSE_SECONDS = 0.8
/** A sentence end starts a new line once the line is this long. */
const SENTENCE_LINE_SECONDS = 6
const MAX_LINE_SECONDS = 20

/**
 * Lines from timed words: a new line at a pause, at a sentence end once the
 * line is a few seconds long, or when a line gets too long. Each line starts
 * when its first word is said, so timestamps are exact rather than per
 * recognized segment.
 */
export function linesFromWords(words: TimedWord[]): TranscriptLine[] {
  const lines: TranscriptLine[] = []
  let current: TimedWord[] = []
  const flush = () => {
    const first = current[0]
    const last = current[current.length - 1]
    if (first && last) {
      lines.push({
        start: first.start,
        end: last.end,
        text: current.map((word) => word.text).join(' '),
        words: current,
      })
    }
    current = []
  }
  for (const word of words) {
    const first = current[0]
    const last = current[current.length - 1]
    if (first && last) {
      const pause = word.start - last.end >= LINE_PAUSE_SECONDS
      const sentence =
        /[.!?…]["')\]]*$/.test(last.text) &&
        last.end - first.start >= SENTENCE_LINE_SECONDS
      const long = word.end - first.start > MAX_LINE_SECONDS
      if (pause || sentence || long) flush()
    }
    current.push(word)
  }
  flush()
  return lines
}

export function formatTranscript(lines: TranscriptLine[]): string {
  return lines.map((line) => `[${clock(line.start)}] ${line.text}`).join('\n')
}
