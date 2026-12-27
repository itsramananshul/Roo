import { describe, expect, it } from 'bun:test'
import { MemoCache } from './cache'
import { earliestNext } from './call'
import { linesFromWords, type TranscriptLine } from './captions'
import {
  chooseBoundaries,
  pauseSignals,
  planChapters,
  topicSignals,
} from './chapters'
import { changedShare, type SignatureSample } from './frames'
import { encodeGif, lzwEncode } from './gif'
import type { MediaItem } from './media'
import { linesAround, parseTime, searchScreen, searchSpeech } from './search'
import {
  dedupeSlides,
  type Slide,
  segmentSlides,
  slideSampleTimes,
} from './slides'
import {
  containsPhrase,
  contentTerms,
  editDistance,
  keyTerms,
  normalizeText,
  soundsAlike,
  stem,
  textContainment,
  textSimilarity,
} from './text-match'
import { chooseWorkplace, matchMediaItem } from './workspace'

const CELLS = 32 * 18

function flat(value: number): number[] {
  return new Array(CELLS).fill(value)
}

function item(overrides: Partial<MediaItem> = {}): MediaItem {
  return {
    index: 0,
    tag: 'video',
    title: '',
    src: 'https://example.com/a.mp4',
    source: 'url',
    drm: false,
    duration: 60,
    currentTime: 0,
    paused: true,
    ended: false,
    muted: false,
    playbackRate: 1,
    readyState: 4,
    networkState: 1,
    videoWidth: 1280,
    videoHeight: 720,
    rect: { x: 0, y: 0, width: 640, height: 360 },
    tracks: [],
    ...overrides,
  }
}

describe('workspace', () => {
  it('never drives a tab the user is looking at', () => {
    expect(chooseWorkplace({ shown: true, relation: 'own' })).toBe('copy')
    expect(chooseWorkplace({ shown: true, relation: 'unchecked' })).toBe('copy')
    expect(chooseWorkplace({ shown: false, relation: 'own' })).toBe('in-place')
    expect(chooseWorkplace({ shown: false, relation: 'unchecked' })).toBe(
      'in-place',
    )
    expect(chooseWorkplace({ shown: false, relation: 'user' })).toBe('copy')
    expect(chooseWorkplace({ shown: false, relation: 'other' })).toBe('copy')
  })

  it('finds the same player in the copy', () => {
    const wanted = item({ index: 1, src: 'https://example.com/b.mp4' })
    const copy = [
      item({ index: 0 }),
      item({ index: 1, src: 'https://example.com/c.mp4' }),
      item({ index: 2, src: 'https://example.com/b.mp4' }),
    ]
    expect(matchMediaItem(wanted, copy)?.index).toBe(2)
    // A stream's blob: URL differs per load: same slot instead.
    const stream = item({ index: 1, source: 'mse', src: 'blob:x' })
    expect(matchMediaItem(stream, copy)?.index).toBe(1)
    // No such slot: the copy's main player.
    const lone = item({ index: 4, source: 'mse', src: 'blob:y' })
    expect(matchMediaItem(lone, [item({ index: 0 })])?.index).toBe(0)
    expect(matchMediaItem(lone, [])).toBeUndefined()
  })

  it('prefers the copy player that is in view when no slot matches', () => {
    const wanted = item({ index: 5, src: 'https://example.com/talk.mp4' })
    const offscreen = item({
      index: 0,
      source: 'mse',
      src: 'blob:a',
      rect: { x: 0, y: 2000, width: 640, height: 360 },
    })
    const inview = item({
      index: 1,
      source: 'mse',
      src: 'blob:b',
      rect: { x: 0, y: 0, width: 640, height: 360 },
    })
    const viewport = { width: 1280, height: 800 }
    expect(matchMediaItem(wanted, [offscreen, inview], viewport)?.index).toBe(1)
    expect(matchMediaItem(wanted, [offscreen, inview])?.index).toBe(0)
  })

  it('takes no player in the copy that shows another video', () => {
    const stream = item({ source: 'mse', src: 'blob:x', duration: 12 })
    const inCopy = (overrides: Partial<MediaItem>) =>
      matchMediaItem(stream, [
        item({ source: 'mse', src: 'blob:y', duration: 12, ...overrides }),
      ])
    expect(inCopy({ duration: 8 })).toBeUndefined()
    expect(inCopy({ duration: 'live' })).toBeUndefined()
    expect(inCopy({ videoWidth: 360, videoHeight: 640 })).toBeUndefined()
    // Another quality of the same video, or one that has not loaded yet.
    expect(
      inCopy({ duration: 12.1, videoWidth: 426, videoHeight: 240 }),
    ).toBeDefined()
    expect(inCopy({ duration: null, videoWidth: 0 })).toBeDefined()

    const file = item({ src: 'https://a.example.com/talk.mp4?sign=1' })
    const files = (src: string) => matchMediaItem(file, [item({ src })])
    expect(files('https://b.example.com/talk.mp4?sign=2')).toBeDefined()
    expect(files('https://a.example.com/advert.mp4')).toBeUndefined()
  })
})

describe('slides', () => {
  it('samples a span within the budget', () => {
    const short = slideSampleTimes({ from: 0, to: 10 })
    expect(short.step).toBe(2)
    expect(short.times[0]).toBeCloseTo(0.05)
    expect(short.times).toHaveLength(5)
    const long = slideSampleTimes({ from: 0, to: 4000 })
    expect(long.step).toBe(10)
    expect(long.times.length).toBeLessThanOrEqual(400)
  })

  it('counts changed cells', () => {
    const a = flat(100)
    const b = flat(100)
    for (let i = 0; i < 20; i++) b[i] = 200
    expect(changedShare(a, b)).toBeCloseTo(20 / CELLS)
    expect(changedShare(a, flat(110))).toBe(0)
  })

  it('splits samples at cuts, drift and flashes', () => {
    const samples: SignatureSample[] = [
      { time: 0, signature: flat(0) }, // fade-in: too short
      { time: 1, signature: flat(50) },
      { time: 3, signature: flat(50) },
      { time: 5, signature: flat(55) },
      { time: 7, signature: flat(61) }, // drifted 11 from the first
      { time: 9, signature: flat(61) },
      { time: 11, signature: flat(200) }, // cut
      { time: 11.5, signature: flat(10) }, // flash
      { time: 12, signature: flat(200) },
      { time: 14, signature: flat(200) },
    ]
    const segments = segmentSlides(samples, { end: 16 })
    expect(
      segments.map(({ start, end, frameTime }) => [start, end, frameTime]),
    ).toEqual([
      // The fade-in joins the first slide.
      [0, 7, 5],
      // A sample cut short by the flash joins what was before it.
      [7, 12, 9],
      [12, 16, 14],
    ])
  })

  function candidate(
    start: number,
    end: number,
    text: string,
    level: number,
  ): Omit<Slide, 'number' | 'appearances'> {
    return {
      start,
      end,
      frameTime: end - 1,
      path: `/tmp/${start}.jpg`,
      width: 1280,
      height: 720,
      text,
      lines: [],
      signature: flat(level),
    }
  }

  it('merges build-ups and folds revisits into one slide', () => {
    const slides = dedupeSlides([
      candidate(0, 10, 'Graphs\nNodes and edges', 40),
      candidate(10, 20, 'Shortest paths\n- relax edges', 120),
      candidate(
        20,
        30,
        'Shortest paths\n- relax edges\n- pick the minimum',
        125,
      ),
      candidate(30, 40, 'Graphs\nNodes and edges', 41),
      candidate(40, 50, 'Questions?', 220),
    ])
    expect(slides.map((s) => s.number)).toEqual([1, 2, 3])
    expect(slides[0]?.appearances).toEqual([
      { start: 0, end: 10 },
      { start: 30, end: 40 },
    ])
    expect(slides[1]).toMatchObject({
      start: 10,
      end: 30,
      text: 'Shortest paths\n- relax edges\n- pick the minimum',
      path: '/tmp/20.jpg',
      appearances: [{ start: 10, end: 30 }],
    })
    expect(slides[2]?.text).toBe('Questions?')
  })

  it('keeps different slides that look alike apart', () => {
    const slides = dedupeSlides([
      candidate(0, 10, 'Agenda: one', 40),
      candidate(10, 20, 'Results: two', 40),
    ])
    expect(slides).toHaveLength(2)
  })
})

describe('text matching', () => {
  it('normalizes, stems and finds phrases', () => {
    expect(normalizeText('Café — Déjà-vu!')).toBe('cafe deja vu')
    expect(stem('algorithms')).toBe('algorithm')
    expect(stem('cats')).toBe('cats')
    expect(containsPhrase('We ran the algorithm twice', 'algorithms')).toBe(
      true,
    )
    expect(containsPhrase('graph theory', 'theory graph')).toBe(false)
  })

  it('accepts misheard names, not different words', () => {
    expect(editDistance('kitten', 'sitting')).toBe(3)
    expect(editDistance('belman', 'bellman')).toBe(1)
    expect(soundsAlike('belman', 'bellman')).toBe(true)
    expect(soundsAlike('dykstra', 'dijkstra')).toBe(true)
    expect(soundsAlike('heights', 'weights')).toBe(false)
    expect(soundsAlike('cat', 'cut')).toBe(false)
    expect(soundsAlike('model', 'modal2')).toBe(false)
    expect(containsPhrase('Belman Ford is slower', 'Bellman-Ford')).toBe(false)
  })

  it('scores containment and similarity', () => {
    expect(textContainment('a b c', 'a b c d')).toBe(1)
    expect(textSimilarity('a b c', 'a b c d')).toBe(0.75)
    expect(textSimilarity('', '')).toBe(1)
  })

  it('picks distinctive terms', () => {
    const docs = [
      'pasta pasta sauce garlic and the tomato',
      'stars galaxies telescope and the orbit',
    ]
    const terms = keyTerms(docs[0] as string, docs, 3)
    expect(terms[0]).toBe('pasta')
    expect(terms).not.toContain('the')
  })

  it('keeps Chinese and Japanese terms for topics and key words', () => {
    expect(contentTerms('机器学习')).toEqual(['机', '器', '学', '习'])
    const terms = keyTerms('机器学习的基础', ['机器学习的基础', '烹饪食谱'], 4)
    expect(terms.length).toBeGreaterThan(0)
    expect(terms.every((term) => /\p{Script=Han}/u.test(term))).toBe(true)
    const lines: TranscriptLine[] = []
    for (let t = 0; t < 4; t++) {
      lines.push({ start: t, end: t + 0.9, text: '机器学习算法基础' })
    }
    for (let t = 4; t < 8; t++) {
      lines.push({ start: t, end: t + 0.9, text: '烹饪食谱食材调味' })
    }
    expect(
      topicSignals(lines, 2).some((signal) => signal.kind === 'topic'),
    ).toBe(true)
  })
})

describe('search', () => {
  it('parses times', () => {
    expect(parseTime('75')).toBe(75)
    expect(parseTime('01:15')).toBe(75)
    expect(parseTime('1:02:03.5')).toBe(3723.5)
    expect(parseTime(12.5)).toBe(12.5)
    expect(parseTime('1:75')).toBeUndefined()
    expect(parseTime('1:60:00')).toBeUndefined()
    expect(parseTime('soon')).toBeUndefined()
    expect(parseTime(-1)).toBeUndefined()
  })

  const timed: TranscriptLine = {
    start: 4,
    end: 7,
    text: "We use Dijkstra's algorithm.",
    words: [
      { text: 'We', start: 4, end: 4.3 },
      { text: 'use', start: 4.4, end: 5 },
      { text: "Dijkstra's", start: 5.2, end: 5.8 },
      { text: 'algorithm.', start: 5.8, end: 6.4 },
    ],
  }
  const untimed: TranscriptLine = {
    start: 30,
    end: 34,
    text: 'Dijkstra’s algorithms are greedy.',
  }

  it('finds what is said, to the word when timed', () => {
    const hits = searchSpeech([untimed, timed], ["dijkstra's algorithm"])
    expect(hits).toEqual([
      {
        phrase: "dijkstra's algorithm",
        time: 5.2,
        end: 6.4,
        context: timed.text,
        approximate: false,
      },
      {
        phrase: "dijkstra's algorithm",
        time: 30,
        end: 34,
        context: untimed.text,
        approximate: true,
      },
    ])
    expect(searchSpeech([timed], ['bellman ford'])).toEqual([])
  })

  it('finds names the recognizer misspelled, marked as heard', () => {
    const line: TranscriptLine = {
      start: 36,
      end: 40,
      text: 'Belman Ford is slower.',
      words: [
        { text: 'Belman', start: 36.2, end: 36.6 },
        { text: 'Ford', start: 36.6, end: 37 },
        { text: 'is', start: 37.1, end: 37.2 },
        { text: 'slower.', start: 37.3, end: 37.8 },
      ],
    }
    const plain: TranscriptLine = {
      start: 50,
      end: 54,
      text: 'Back to Dykstra for a moment.',
    }
    expect(searchSpeech([line, plain], ['Bellman-Ford', 'Dijkstra'])).toEqual([
      {
        phrase: 'Bellman-Ford',
        time: 36.2,
        end: 37,
        context: line.text,
        approximate: false,
        heard: 'Belman Ford',
      },
      {
        phrase: 'Dijkstra',
        time: 50,
        end: 54,
        context: plain.text,
        approximate: true,
        heard: 'dykstra',
      },
    ])
  })

  it('finds phrases that run over two caption lines', () => {
    const lines = [
      { start: 1, end: 3, text: 'today we talk about machine' },
      { start: 3, end: 5, text: 'learning and its limits' },
    ]
    expect(searchSpeech(lines, ['machine learning'])).toEqual([
      {
        phrase: 'machine learning',
        time: 1,
        end: 5,
        context: 'today we talk about machine learning and its limits',
        approximate: true,
      },
    ])
    expect(searchSpeech(lines, ['talk about'])).toEqual([
      {
        phrase: 'talk about',
        time: 1,
        end: 3,
        context: 'today we talk about machine',
        approximate: true,
      },
    ])
    expect(searchSpeech(lines, ['machone learning'])).toEqual([
      {
        phrase: 'machone learning',
        time: 1,
        end: 5,
        context: 'today we talk about machine learning and its limits',
        approximate: true,
        heard: 'machine learning',
      },
    ])
  })

  it('does not join untimed lines across a long silence', () => {
    expect(
      searchSpeech(
        [
          { start: 1, end: 3, text: 'machine' },
          { start: 400, end: 402, text: 'learning' },
        ],
        ['machine learning'],
      ),
    ).toEqual([])
    expect(
      searchSpeech(
        [
          { start: 1, end: 3, text: 'machine' },
          { start: 3, end: 5, text: 'learning' },
        ],
        ['machine learning'],
      ),
    ).toHaveLength(1)
  })

  it('finds what is shown on every appearance', () => {
    const slide: Slide = {
      number: 2,
      start: 10,
      end: 20,
      appearances: [
        { start: 10, end: 20 },
        { start: 50, end: 55 },
      ],
      frameTime: 19,
      path: '/tmp/s2.jpg',
      width: 1280,
      height: 720,
      text: 'Shortest paths\nBellman-Ford handles negative edges',
      lines: [],
      signature: flat(0),
    }
    const hits = searchScreen([slide], ['bellman ford'])
    expect(hits.map((hit) => [hit.time, hit.slide, hit.context])).toEqual([
      [10, 2, 'Bellman-Ford handles negative edges'],
      [50, 2, 'Bellman-Ford handles negative edges'],
    ])
  })

  it('finds words in Chinese and Japanese text', () => {
    expect(
      searchSpeech(
        [{ start: 2, end: 4, text: '今日は機械学習について話します' }],
        ['機械学習'],
      ),
    ).toEqual([
      {
        phrase: '機械学習',
        time: 2,
        end: 4,
        context: '今日は機械学習について話します',
        approximate: true,
      },
    ])
    expect(
      searchSpeech(
        [{ start: 5, end: 7, text: '今天我们讨论机器学习的基础' }],
        ['机器学习'],
      ),
    ).toEqual([
      {
        phrase: '机器学习',
        time: 5,
        end: 7,
        context: '今天我们讨论机器学习的基础',
        approximate: true,
      },
    ])
    const slide: Slide = {
      number: 1,
      start: 0,
      end: 10,
      appearances: [{ start: 0, end: 10 }],
      frameTime: 9,
      path: '/tmp/s.jpg',
      width: 1280,
      height: 720,
      text: '第一章 机器学习的基础',
      lines: [],
      signature: flat(0),
    }
    expect(
      searchScreen([slide], ['机器学习']).map((hit) => hit.context),
    ).toEqual(['第一章 机器学习的基础'])
  })

  it('picks the line being said at a time', () => {
    const lines = [
      { start: 0, end: 3, text: 'one' },
      { start: 4, end: 8, text: 'two' },
      { start: 20, end: 24, text: 'three' },
    ]
    const around = linesAround(lines, 5, 10, 10)
    expect(around.current?.text).toBe('two')
    expect(around.lines.map((l) => l.text)).toEqual(['one', 'two'])
    expect(linesAround(lines, 10, 2, 2).current?.text).toBe('two')
  })
})

describe('continue points', () => {
  it('takes the earliest scan stop so neither range is skipped', () => {
    expect(earliestNext(45, 0)).toBe(0)
    expect(earliestNext(0, 45)).toBe(0)
    expect(earliestNext(undefined, 12)).toBe(12)
    expect(earliestNext(12, undefined)).toBe(12)
    expect(earliestNext(undefined, undefined)).toBeUndefined()
  })
})

describe('chapters', () => {
  const cooking = 'pasta sauce garlic tomato basil simmer olive onion'
  const space = 'stars galaxy telescope orbit planet comet nebula moon'
  const lines: TranscriptLine[] = []
  for (let t = 0; t < 300; t += 10) {
    lines.push({ start: t, end: t + (t === 290 ? 6 : 9), text: cooking })
  }
  for (let t = 300; t < 600; t += 10) {
    lines.push({ start: t, end: t + 9, text: space })
  }

  it('finds pauses and topic shifts', () => {
    const pauses = pauseSignals(lines)
    expect(pauses).toHaveLength(1)
    expect(pauses[0]).toMatchObject({ time: 300, kind: 'pause' })
    const topics = topicSignals(lines, 50)
    expect(topics.map((s) => s.time)).toEqual([300])
  })

  it('starts chapters where the signals agree', () => {
    const plan = planChapters({
      from: 0,
      to: 600,
      lines,
      visual: [
        { time: 300, kind: 'slide', strength: 0.6 },
        { time: 150, kind: 'scene', strength: 0.2 },
      ],
      count: 2,
    })
    expect(plan.chapters.map((c) => [c.start, c.end])).toEqual([
      [0, 300],
      [300, 600],
    ])
    expect(plan.chapters[1]?.signals.map((s) => s.kind).sort()).toEqual([
      'pause',
      'slide',
      'topic',
    ])
    expect(plan.chapters[0]?.keyTerms).toContain('pasta')
    expect(plan.chapters[1]?.keyTerms).toContain('galaxy')
    expect(plan.chapters[1]?.excerpt.startsWith('stars galaxy')).toBe(true)
    expect(plan.moments.map((m) => m.time)).toEqual([300])
  })

  it('breaks ties toward even chapters', () => {
    const at = (time: number, score: number) => ({ time, score, signals: [] })
    const chosen = chooseBoundaries(
      [at(12, 1.5), at(24, 1.3), at(36, 1.5), at(50, 1.5), at(60, 1.5)],
      { from: 0, to: 72, count: 2, minLength: 20 },
    )
    expect(chosen.map((b) => b.time)).toEqual([36])
    const three = chooseBoundaries(
      [at(12, 1.5), at(24, 1.3), at(36, 1.5), at(50, 1.5), at(60, 1.5)],
      { from: 0, to: 72, count: 3, minLength: 20 },
    )
    expect(three.map((b) => b.time)).toEqual([12, 36])
    // A clearly stronger boundary still wins over balance.
    expect(
      chooseBoundaries([at(12, 3), at(36, 1.5)], {
        from: 0,
        to: 72,
        count: 2,
        minLength: 20,
      }).map((b) => b.time),
    ).toEqual([12])
  })

  it('makes one chapter without signals', () => {
    const plan = planChapters({ from: 0, to: 60, lines: [], visual: [] })
    expect(plan.chapters).toHaveLength(1)
    expect(plan.chapters[0]).toMatchObject({ start: 0, end: 60, words: 0 })
  })
})

describe('transcript lines from timed words', () => {
  it('breaks at pauses, sentence ends and length', () => {
    const word = (text: string, start: number, end = start + 0.4) => ({
      text,
      start,
      end,
    })
    const lines = linesFromWords([
      word('Hello', 0),
      word('there.', 0.5),
      // 1.1 s pause, then a sentence longer than 6 s
      ...Array.from({ length: 13 }, (_, i) => word('w', 2 + i * 0.5)),
      word('ends.', 8.5),
      // then one long run without pauses or sentence ends
      word('More', 9.3),
      ...Array.from({ length: 50 }, (_, i) => word('x', 9.8 + i * 0.5)),
    ])
    expect(
      lines.map((l) => [
        Math.round(l.start * 10) / 10,
        l.text.split(' ').length,
      ]),
    ).toEqual([
      [0, 2],
      [2, 14],
      [9.3, 40],
      [29.3, 11],
    ])
    for (const line of lines) expect(line.end - line.start).toBeLessThan(20)
    expect(lines[0]?.words?.[1]?.text).toBe('there.')
  })
})

describe('cache', () => {
  it('expires and evicts the least recent entry', () => {
    let now = 0
    const cache = new MemoCache<number>(100, 2, () => now)
    cache.set('a', 1)
    cache.set('b', 2)
    expect(cache.get('a')).toBe(1) // a is now the most recent
    cache.set('c', 3)
    expect(cache.get('b')).toBeUndefined()
    expect(cache.get('a')).toBe(1)
    now = 200
    expect(cache.get('c')).toBeUndefined()
  })
})

/** GIF LZW decoder (spec section 22 / appendix F), for the round trip. */
function lzwDecode(
  data: Uint8Array,
  minCodeSize: number,
  count: number,
): number[] {
  const clear = 1 << minCodeSize
  const eoi = clear + 1
  let codeSize = minCodeSize + 1
  let dict: number[][] = []
  const reset = () => {
    dict = []
    for (let i = 0; i < clear; i++) dict.push([i])
    dict.push([], [])
    codeSize = minCodeSize + 1
  }
  reset()
  const out: number[] = []
  let prev: number[] | null = null
  let bit = 0
  const read = () => {
    let code = 0
    for (let i = 0; i < codeSize; i++, bit++) {
      const byte = data[bit >> 3] as number
      code |= ((byte >> (bit & 7)) & 1) << i
    }
    return code
  }
  while (bit + codeSize <= data.length * 8) {
    const code = read()
    if (code === clear) {
      reset()
      prev = null
      continue
    }
    if (code === eoi) break
    let entry: number[]
    if (code < dict.length) entry = dict[code] as number[]
    else if (code === dict.length && prev) entry = [...prev, prev[0] as number]
    else throw new Error(`bad code ${code} at ${dict.length}`)
    out.push(...entry)
    if (prev && dict.length < 4096) dict.push([...prev, entry[0] as number])
    prev = entry
    if (dict.length === 1 << codeSize && codeSize < 12) codeSize++
  }
  expect(out).toHaveLength(count)
  return out
}

/** Joins GIF data sub-blocks starting at `offset`. */
function subBlocks(bytes: Uint8Array, offset: number): Uint8Array {
  const parts: number[] = []
  let at = offset
  while (bytes[at] !== 0) {
    const size = bytes[at] as number
    parts.push(...bytes.subarray(at + 1, at + 1 + size))
    at += size + 1
  }
  return Uint8Array.from(parts)
}

describe('gif', () => {
  it('round-trips LZW across table resets', () => {
    let seed = 7
    const random = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed
    }
    for (const [length, symbols] of [
      [1, 4],
      [1000, 2],
      [60_000, 256],
      [60_000, 3],
    ] as const) {
      const indices = Uint8Array.from({ length }, () => random() % symbols)
      const encoded = lzwEncode(indices, 8)
      expect(encoded[encoded.length - 1]).toBe(0)
      const decoded = lzwDecode(subBlocks(encoded, 0), 8, length)
      expect(decoded).toEqual([...indices])
    }
  })

  it('writes a looping GIF89a whose pixels decode to the frame colors', () => {
    const width = 4
    const height = 2
    const frame = (left: number[], right: number[]) => {
      const rgba = new Uint8Array(width * height * 4)
      for (let p = 0; p < width * height; p++) {
        const color = p % width < 2 ? left : right
        rgba.set([...color, 255], p * 4)
      }
      return { rgba, delayMs: 125 }
    }
    const gif = encodeGif(
      [frame([255, 0, 0], [0, 0, 255]), frame([0, 255, 0], [255, 255, 255])],
      width,
      height,
    )
    expect(new TextDecoder().decode(gif.subarray(0, 6))).toBe('GIF89a')
    expect(gif[gif.length - 1]).toBe(0x3b)
    expect(new TextDecoder().decode(gif.subarray(784, 795))).toBe('NETSCAPE2.0')
    const palette = gif.subarray(13, 13 + 768)
    // First frame: GCE (8 bytes) at 800, descriptor (10) at 808, min code at 818.
    expect(gif[800]).toBe(0x21)
    expect(gif[804]).toBe(13) // 125 ms in hundredths, rounded
    expect(gif[808]).toBe(0x2c)
    expect(gif[818]).toBe(8)
    const pixels = lzwDecode(subBlocks(gif, 819), 8, width * height)
    const rgbOf = (index: number) => [
      ...palette.subarray(index * 3, index * 3 + 3),
    ]
    const near = (a: number[], b: number[]) =>
      a.every((v, i) => Math.abs(v - (b[i] as number)) <= 8)
    expect(near(rgbOf(pixels[0] as number), [255, 0, 0])).toBe(true)
    expect(near(rgbOf(pixels[3] as number), [0, 0, 255])).toBe(true)
  })
})
