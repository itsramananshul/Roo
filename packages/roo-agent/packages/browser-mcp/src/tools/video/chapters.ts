import type { TranscriptLine } from './captions'
import { contentTerms, cosineSimilarity, keyTerms } from './text-match'

/**
 * Candidate chapter boundaries for the `video` chapters action. The tool does
 * not summarize (no model call): it finds where things change and hands the
 * agent a timeline to write the summary from.
 *
 * Signals, each a candidate time with a strength:
 *   slide    the slide changed (picture and text)              1.0
 *   scene    the picture changed (cut) without slide text       0.6
 *   pause    a silence of 1.5 s or more in the speech           up to 0.5
 *   topic    the words before and after a point share little    up to 0.9
 *            (lexical cohesion over a window either side, as
 *            in TextTiling); only local minima of similarity
 *
 * Signals within a few seconds of each other are one candidate; the strongest
 * candidates at least `minLength` apart become chapter starts.
 */

export type SignalKind = 'slide' | 'scene' | 'pause' | 'topic'

export interface Signal {
  time: number
  kind: SignalKind
  strength: number
  detail?: string
}

export interface Boundary {
  time: number
  score: number
  signals: Signal[]
}

export const CHAPTER_LIMITS = {
  CLUSTER_SECONDS: 8,
  MIN_PAUSE: 1.5,
  MIN_SCORE: 0.35,
  MAX_CHAPTERS: 20,
  MAX_MOMENTS: 30,
} as const

/** Pauses between consecutive lines (or words, when timed) of speech. */
export function pauseSignals(lines: TranscriptLine[]): Signal[] {
  const spans = lines.flatMap((line) =>
    line.words?.length
      ? line.words.map((word) => ({ start: word.start, end: word.end }))
      : [{ start: line.start, end: line.end }],
  )
  spans.sort((a, b) => a.start - b.start)
  const signals: Signal[] = []
  for (let i = 1; i < spans.length; i++) {
    const before = spans[i - 1] as { start: number; end: number }
    const after = spans[i] as { start: number; end: number }
    const gap = after.start - Math.max(before.end, before.start)
    if (gap >= CHAPTER_LIMITS.MIN_PAUSE) {
      signals.push({
        time: after.start,
        kind: 'pause',
        strength: Math.min(0.5, gap / 6),
        detail: `${gap.toFixed(1)} s pause`,
      })
    }
  }
  return signals
}

/**
 * Topic shifts: at each line start, the cosine similarity of the content
 * words in the window before and after; low similarity at a local minimum
 * is a shift.
 */
export function topicSignals(
  lines: TranscriptLine[],
  window: number,
): Signal[] {
  if (lines.length < 4) return []
  const points = lines.map((line) => line.start)
  const terms = lines.map((line) => ({
    time: line.start,
    terms: contentTerms(line.text),
  }))
  const around = (time: number) => {
    const before: string[] = []
    const after: string[] = []
    for (const entry of terms) {
      if (entry.time >= time - window && entry.time < time) {
        before.push(...entry.terms)
      } else if (entry.time >= time && entry.time < time + window) {
        after.push(...entry.terms)
      }
    }
    return { before, after }
  }
  const scored = points.map((time) => {
    const { before, after } = around(time)
    // Too little text on either side says nothing about a topic.
    if (before.length < 8 || after.length < 8) return { time, sim: null }
    return { time, sim: cosineSimilarity(before, after) }
  })
  const signals: Signal[] = []
  for (let i = 0; i < scored.length; i++) {
    const here = scored[i] as { time: number; sim: number | null }
    if (here.sim === null) continue
    const left = scored[i - 1]?.sim ?? null
    const right = scored[i + 1]?.sim ?? null
    const minimum =
      (left === null || here.sim <= left) &&
      (right === null || here.sim <= right)
    if (!minimum) continue
    const strength = Math.max(0, Math.min(0.9, (1 - here.sim) * 0.9))
    if (strength >= 0.3) {
      signals.push({
        time: here.time,
        kind: 'topic',
        strength,
        detail: `words before/after overlap ${Math.round(here.sim * 100)}%`,
      })
    }
  }
  return signals
}

/** Groups signals that fall within a few seconds of each other. */
export function clusterSignals(
  signals: Signal[],
  seconds: number = CHAPTER_LIMITS.CLUSTER_SECONDS,
): Boundary[] {
  const sorted = [...signals].sort((a, b) => a.time - b.time)
  const clusters: Signal[][] = []
  for (const signal of sorted) {
    const current = clusters[clusters.length - 1]
    const first = current?.[0]
    if (current && first && signal.time - first.time <= seconds) {
      current.push(signal)
    } else {
      clusters.push([signal])
    }
  }
  return clusters.map((cluster) => {
    // A visual change is where a chapter visibly starts; otherwise the
    // strongest signal's time.
    const visual = cluster.find((s) => s.kind === 'slide' || s.kind === 'scene')
    const strongest = cluster.reduce((best, s) =>
      s.strength > best.strength ? s : best,
    )
    const byKind = new Map<SignalKind, number>()
    for (const s of cluster) {
      byKind.set(s.kind, Math.max(byKind.get(s.kind) ?? 0, s.strength))
    }
    const score = [...byKind.values()].reduce((sum, value) => sum + value, 0)
    return {
      time: (visual ?? strongest).time,
      score: Math.round(score * 100) / 100,
      signals: cluster,
    }
  })
}

/**
 * The strongest boundaries at least `minLength` apart, in time order. Ties
 * (and near ties) go to the boundary that leaves the most even chapters.
 */
export function chooseBoundaries(
  boundaries: Boundary[],
  input: { from: number; to: number; count: number; minLength: number },
): Boundary[] {
  const span = Math.max(1, input.to - input.from)
  const ideal = span / Math.max(1, input.count)
  const pool = boundaries.filter(
    (b) =>
      b.score >= CHAPTER_LIMITS.MIN_SCORE &&
      b.time - input.from >= input.minLength / 2 &&
      input.to - b.time >= input.minLength / 2,
  )
  const chosen: Boundary[] = []
  while (chosen.length < input.count - 1) {
    const edges = [input.from, input.to, ...chosen.map((b) => b.time)]
    let best: Boundary | undefined
    let bestValue = Number.NEGATIVE_INFINITY
    for (const boundary of pool) {
      if (chosen.includes(boundary)) continue
      if (
        chosen.some((b) => Math.abs(b.time - boundary.time) < input.minLength)
      ) {
        continue
      }
      const room = Math.min(...edges.map((e) => Math.abs(e - boundary.time)))
      const value = boundary.score + 0.25 * Math.min(1, room / ideal)
      if (value > bestValue) {
        best = boundary
        bestValue = value
      }
    }
    if (!best) break
    chosen.push(best)
  }
  return chosen.sort((a, b) => a.time - b.time)
}

export interface ChapterPlan {
  start: number
  end: number
  /** Why the chapter starts here (empty for the first). */
  signals: Signal[]
  score: number
  excerpt: string
  words: number
  keyTerms: string[]
}

const EXCERPT_CHARS = 400

function excerptOf(text: string): string {
  if (text.length <= EXCERPT_CHARS) return text
  const cut = text.lastIndexOf(' ', EXCERPT_CHARS)
  return `${text.slice(0, cut > 0 ? cut : EXCERPT_CHARS)} …`
}

/** Default chapter count for a span: about one per three minutes, 2..12. */
export function defaultChapterCount(span: number): number {
  return Math.max(2, Math.min(12, Math.round(span / 180)))
}

/**
 * Plans chapters over [from, to) from the transcript and visual signals.
 * Returns chapters plus the strongest moments (all candidate boundaries,
 * chosen or not) for the agent to mention.
 */
export function planChapters(input: {
  from: number
  to: number
  lines: TranscriptLine[]
  visual: Signal[]
  count?: number
  minLength?: number
}): { chapters: ChapterPlan[]; moments: Boundary[] } {
  const span = Math.max(1, input.to - input.from)
  const count = Math.min(
    CHAPTER_LIMITS.MAX_CHAPTERS,
    input.count ?? defaultChapterCount(span),
  )
  const minLength =
    input.minLength ?? Math.max(20, Math.min(120, span / (count * 2)))
  const window = Math.max(20, Math.min(90, span / 12))
  const lines = input.lines.filter(
    (line) => line.start >= input.from && line.start < input.to,
  )
  const signals = [
    // What is on screen when the range starts is not a change.
    ...input.visual.filter(
      (s) => s.time > input.from + 1 && s.time < input.to - 1,
    ),
    ...pauseSignals(lines),
    ...topicSignals(lines, window),
  ]
  const boundaries = clusterSignals(signals)
  const chosen = chooseBoundaries(boundaries, {
    from: input.from,
    to: input.to,
    count,
    minLength,
  })
  const starts = [input.from, ...chosen.map((b) => b.time)]
  const texts = starts.map((start, i) => {
    const end = starts[i + 1] ?? input.to
    return lines
      .filter((line) => line.start >= start && line.start < end)
      .map((line) => line.text)
      .join(' ')
  })
  const chapters = starts.map((start, i) => {
    const boundary = i === 0 ? undefined : chosen[i - 1]
    const text = texts[i] ?? ''
    return {
      start,
      end: starts[i + 1] ?? input.to,
      signals: boundary?.signals ?? [],
      score: boundary?.score ?? 0,
      excerpt: excerptOf(text),
      words: text ? text.split(/\s+/).length : 0,
      keyTerms: text ? keyTerms(text, texts) : [],
    }
  })
  const moments = [...boundaries]
    .filter((b) => b.score >= CHAPTER_LIMITS.MIN_SCORE)
    .sort((a, b) => b.score - a.score)
    .slice(0, CHAPTER_LIMITS.MAX_MOMENTS)
    .sort((a, b) => a.time - b.time)
  return { chapters, moments }
}
