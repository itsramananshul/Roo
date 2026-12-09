import type { TranscriptLine } from './captions'
import type { Slide } from './slides'
import { findTokenRuns, tokens } from './text-match'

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
    for (const line of lines) {
      if (line.words?.length) {
        // Token stream with the word each token came from.
        const stream: { token: string; word: number }[] = []
        line.words.forEach((word, index) => {
          for (const token of tokens(word.text))
            stream.push({ token, word: index })
        })
        const runs = speechRuns(
          stream.map((entry) => entry.token),
          query,
        )
        for (const run of runs) {
          const firstIndex = (stream[run.start] as { word: number }).word
          const lastIndex = (
            stream[run.start + query.length - 1] as { word: number }
          ).word
          const first = line.words[firstIndex]
          const last = line.words[lastIndex]
          if (!first || !last) continue
          hits.push({
            phrase,
            time: first.start,
            end: last.end,
            context: line.text,
            approximate: false,
            ...(run.fuzzy && {
              heard: line.words
                .slice(firstIndex, lastIndex + 1)
                .map((word) => word.text)
                .join(' '),
            }),
          })
        }
        continue
      }
      const lineTokens = tokens(line.text)
      for (const run of speechRuns(lineTokens, query)) {
        hits.push({
          phrase,
          time: line.start,
          end: line.end,
          context: line.text,
          approximate: true,
          ...(run.fuzzy && {
            heard: lineTokens
              .slice(run.start, run.start + query.length)
              .join(' '),
          }),
        })
        // The line's time is all there is: one hit per line is enough.
        break
      }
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
