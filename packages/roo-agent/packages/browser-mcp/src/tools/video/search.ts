import type { TranscriptLine } from './captions'
import type { Slide } from './slides'
import { findTokenRuns, tokens } from './text-match'

/** Untimed caption lines joined into one search block only when close together. */
const UNTIMED_LINE_MAX_GAP = 1.5

/**
 * `video` find and moment: where words are said or shown, and what is going
 * on at a given time.
 */

/** "14:05", "1:02:05", "845", "845.5" or 845 -> seconds; undefined if unreadable. */
export function parseTime(value: string | number): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? value : undefined
  }
  const trimmed = value.trim()
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed)
  const match = /^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/.exec(trimmed)
  if (!match) return undefined
  const hours = Number(match[1] ?? 0)
  const minutes = Number(match[2])
  const seconds = Number(match[3])
  if (seconds >= 60 || (match[1] !== undefined && minutes >= 60)) {
    return undefined
  }
  return hours * 3600 + minutes * 60 + seconds
}

export interface SpeechHit {
  phrase: string
  /** When the phrase starts being said. */
  time: number
  end: number
  /** The line it was said in. */
  context: string
  /** True when timed only to its line (no per-word timings). */
  approximate: boolean
  /**
   * The words as recognized, when they only sound like the phrase (speech
   * recognition often misspells names: "Belman Ford" for "Bellman-Ford").
   */
  heard?: string
}

/** Token runs of `query` in `haystack`: exact ones, then sound-alikes. */
function speechRuns(
  haystack: string[],
  query: string[],
): { start: number; fuzzy: boolean }[] {
  const exact = findTokenRuns(haystack, query)
  const fuzzy = findTokenRuns(haystack, query, { fuzzy: true }).filter(
    (start) => !exact.includes(start),
  )
  return [
    ...exact.map((start) => ({ start, fuzzy: false })),
    ...fuzzy.map((start) => ({ start, fuzzy: true })),
  ]
}

/** Hits within one line that has per-word timings. */
function timedLineHits(
  line: TranscriptLine,
  phrase: string,
  query: string[],
): SpeechHit[] {
  const words = line.words
  if (!words?.length) return []
  // Token stream with the word each token came from.
  const stream: { token: string; word: number }[] = []
  words.forEach((word, index) => {
    for (const token of tokens(word.text)) stream.push({ token, word: index })
  })
  const hits: SpeechHit[] = []
  const runs = speechRuns(
    stream.map((entry) => entry.token),
    query,
  )
  for (const run of runs) {
    const firstIndex = (stream[run.start] as { word: number }).word
    const lastIndex = (stream[run.start + query.length - 1] as { word: number })
      .word
    const first = words[firstIndex]
    const last = words[lastIndex]
    if (!first || !last) continue
    hits.push({
      phrase,
      time: first.start,
      end: last.end,
      context: line.text,
      approximate: false,
      ...(run.fuzzy && {
        heard: words
          .slice(firstIndex, lastIndex + 1)
          .map((word) => word.text)
          .join(' '),
      }),
    })
  }
  return hits
}

/**
 * Hits across consecutive caption lines without word timings: a phrase can
 * run from the end of one line into the start of the next.
 */
function untimedBlockHits(
  block: TranscriptLine[],
  phrase: string,
  query: string[],
): SpeechHit[] {
  const stream: { token: string; line: number }[] = []
  block.forEach((entry, lineIndex) => {
    for (const token of tokens(entry.text)) {
      stream.push({ token, line: lineIndex })
    }
  })
  const hits: SpeechHit[] = []
  const hitLines = new Set<number>()
  const runs = speechRuns(
    stream.map((entry) => entry.token),
    query,
  )
  for (const run of runs) {
    const first = stream[run.start]
    const last = stream[run.start + query.length - 1]
    if (!first || !last || hitLines.has(first.line)) continue
    // The line's time is all there is: one hit per line is enough.
    hitLines.add(first.line)
    const firstLine = block[first.line] as TranscriptLine
    const lastLine = block[last.line] as TranscriptLine
    hits.push({
      phrase,
      time: firstLine.start,
      end: lastLine.end,
      context: block
        .slice(first.line, last.line + 1)
        .map((entry) => entry.text)
        .join(' '),
      approximate: true,
      ...(run.fuzzy && {
        heard: stream
          .slice(run.start, run.start + query.length)
          .map((entry) => entry.token)
          .join(' '),
      }),
    })
  }
  return hits
}

/**
 * Every place a phrase is said, timed to the word when words are timed.
 * Words that only sound like the phrase count too, marked with `heard`.
 */
export function searchSpeech(
  lines: TranscriptLine[],
  phrases: string[],
): SpeechHit[] {
  const hits: SpeechHit[] = []
  for (const phrase of phrases) {
    const query = tokens(phrase)
    if (query.length === 0) continue
    for (let i = 0; i < lines.length; ) {
      const line = lines[i] as TranscriptLine
      if (line.words?.length) {
        hits.push(...timedLineHits(line, phrase, query))
        i++
        continue
      }
      let end = i + 1
      while (
        end < lines.length &&
        !(lines[end] as TranscriptLine).words?.length &&
        (lines[end] as TranscriptLine).start -
          Math.max(
            (lines[end - 1] as TranscriptLine).end,
            (lines[end - 1] as TranscriptLine).start,
          ) <=
          UNTIMED_LINE_MAX_GAP
      ) {
        end++
      }
      hits.push(
        ...untimedBlockHits(
          lines.slice(i, end) as TranscriptLine[],
          phrase,
          query,
        ),
      )
      i = end
    }
  }
  return hits.sort((a, b) => a.time - b.time)
}

export interface ScreenHit {
  phrase: string
  /** When the slide or picture with the phrase appears. */
  time: number
  end: number
  slide: number
  /** The recognized line(s) holding the phrase. */
  context: string
  path: string
}

/** Every appearance of a slide whose recognized text holds a phrase. */
export function searchScreen(slides: Slide[], phrases: string[]): ScreenHit[] {
  const hits: ScreenHit[] = []
  for (const phrase of phrases) {
    const query = tokens(phrase)
    if (query.length === 0) continue
    for (const slide of slides) {
      if (findTokenRuns(tokens(slide.text), query).length === 0) continue
      const rows = slide.text
        .split('\n')
        .filter((row) => findTokenRuns(tokens(row), query).length > 0)
      const context = (rows.length ? rows : [slide.text.replace(/\s+/g, ' ')])
        .join(' / ')
        .slice(0, 300)
      for (const appearance of slide.appearances) {
        hits.push({
          phrase,
          time: appearance.start,
          end: appearance.end,
          slide: slide.number,
          context,
          path: slide.path,
        })
      }
    }
  }
  return hits.sort((a, b) => a.time - b.time)
}

/** Lines around `time`, and the one being said at it. */
export function linesAround(
  lines: TranscriptLine[],
  time: number,
  before: number,
  after: number,
): { lines: TranscriptLine[]; current?: TranscriptLine } {
  const near = lines.filter(
    (line) =>
      Math.max(line.end, line.start) >= time - before &&
      line.start <= time + after,
  )
  const current =
    near.find(
      (line) =>
        line.start <= time && time < Math.max(line.end, line.start + 0.01),
    ) ?? [...near].reverse().find((line) => line.start <= time)
  return { lines: near, ...(current && { current }) }
}
