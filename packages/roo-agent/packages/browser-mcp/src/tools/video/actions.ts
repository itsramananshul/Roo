import { readFile } from 'node:fs/promises'
import type { ContentBlock, ToolResult } from '../framework'
import { wrapUntrusted } from '../trust-boundary'
import {
  continueHint,
  drivePlayer,
  earliestNext,
  mediaOf,
  slideScans,
  spill,
  targetLabel,
  transcriptFor,
  translateLines,
  type VideoCall,
} from './call'
import { clock, mergeLines, type TranscriptLine } from './captions'
import { planChapters, type Signal } from './chapters'
import { makeGif, recordClip, saveAudio, saveJson } from './export'
import { captureFrames, type SavedFrame, shrinkJpeg } from './frames'
import { durationOf } from './media'
import { readFrameText, screenTextAvailable } from './screen-text'
import {
  linesAround,
  parseTime,
  type ScreenHit,
  type SpeechHit,
  searchScreen,
  searchSpeech,
} from './search'
import {
  exportSlidesPdf,
  exportSlidesPptx,
  findSlides,
  type Slide,
  type SlidesOutcome,
} from './slides'
import type { TranscriptOutcome } from './transcript'

/**
 * The `video` actions that build on transcript, frames and screen text:
 * text, slides, chapters, moment, find, clip, gif and audio. info,
 * transcript, frames and watch stay in video.ts.
 */

function noteLines(notes: string[]): string[] {
  return [...new Set(notes)].map((note) => `Note: ${note}`)
}

async function inlineImage(path: string, edge = 480): Promise<ContentBlock[]> {
  try {
    const small = await shrinkJpeg(await readFile(path), edge, 70)
    return [
      {
        type: 'image',
        data: Buffer.from(small.bytes).toString('base64'),
        mimeType: 'image/jpeg',
      },
    ]
  } catch {
    return []
  }
}

/** The range [from, to) the call covers, in seconds of the video. */
function rangeOf(call: VideoCall): { from: number; to: number } {
  const item = mediaOf(call, 'this')
  const duration = durationOf(item)
  if (duration === null) {
    throw new Error(
      'this player has no seekable length (a live stream or not loaded), so it cannot be scanned.',
    )
  }
  const from = Math.max(0, Math.min(call.args.from ?? 0, duration))
  const to = Math.max(from, Math.min(call.args.to ?? duration, duration))
  return { from, to }
}

function languagesOf(call: VideoCall): string[] | undefined {
  return call.args.language ? [call.args.language] : undefined
}

// ---------------------------------------------------------------- text

export async function textResult(call: VideoCall): Promise<ToolResult> {
  mediaOf(call, 'reading screen text')
  if (!screenTextAvailable()) {
    throw new Error(
      'on-device text recognition is not available here (it needs Roo’s roo-ocr helper on macOS). Use video action="frames" and look at the pictures instead.',
    )
  }
  // Frames at given times, or every frame of a timeline; otherwise each
  // distinct screen once (the slide scan, which also sees a changed line of
  // text on an otherwise unchanged slide).
  if (call.args.at !== undefined || call.args.changesOnly === false) {
    return timedFramesText(call)
  }
  return distinctScreensText(call)
}

async function distinctScreensText(call: VideoCall): Promise<ToolResult> {
  const range = rangeOf(call)
  const outcome = await slidesFor(call, range)
  const body = outcome.slides
    .map((slide) =>
      [
        `[${slide.appearances.map((a) => `${clock(a.start)}–${clock(a.end)}`).join(', ')}] ${slide.path}${slide.confidence !== undefined ? ` (confidence ${slide.confidence})` : ''}`,
        slide.text || '  (no text)',
      ].join('\n'),
    )
    .join('\n\n')
  const { inline, path } = await spill(body, call.page.url, call.args.maxChars)
  const count = outcome.slides.length
  const header = [
    `Screen text of ${targetLabel(call.target)} on page ${call.args.page} from ${clock(range.from)} to ${clock(outcome.next ?? range.to)}: ${count} distinct screen${count === 1 ? '' : 's'} (checked every ${outcome.step.toFixed(1)} s; a screen shown again or built up step by step is listed once, with every time it was on screen), read on this device.`,
    ...noteLines([...call.notes, ...outcome.notes]),
    ...(path ? [`Full text saved to ${path}; showing the start.`] : []),
  ]
  const hint = continueHint(call, 'text', outcome.next)
  const pictures: ContentBlock[] = []
  for (const slide of outcome.slides.slice(0, 2)) {
    const image = await inlineImage(slide.path)
    if (image.length) {
      pictures.push(
        { type: 'text', text: `Screen at ${clock(slide.frameTime)}:` },
        ...image,
      )
    }
  }
  return {
    content: [
      {
        type: 'text',
        text: `${header.join('\n')}${inline ? `\n\n${wrapUntrusted(inline, call.page.url)}` : ''}${hint ? `\n\n${hint}` : ''}`,
      },
      ...pictures,
    ],
    structuredContent: {
      engine: 'apple-vision',
      frames: outcome.slides.map((slide) => ({
        time: slide.frameTime,
        appearances: slide.appearances,
        path: slide.path,
        text: slide.text,
        confidence: slide.confidence,
        lines: slide.lines,
      })),
      ...(path && { path }),
      ...(outcome.next !== undefined && { next: outcome.next }),
    },
  }
}

async function timedFramesText(call: VideoCall): Promise<ToolResult> {
  const { session, item: player } = await drivePlayer(call)
  const frames = await captureFrames({
    session,
    item: player,
    options: {
      from: call.args.from,
      to: call.args.to,
      count: call.args.count ?? (call.args.at ? undefined : 12),
      interval: call.args.interval,
      at: call.args.at,
      changesOnly: false,
      inline: 2,
    },
    budget: call.budget,
    signal: call.ctx.signal,
  })
  const read = await readFrameText(frames.frames, {
    languages: languagesOf(call),
    signal: call.ctx.signal,
  })
  const blocks = read.frames.map((frame) =>
    [
      `[${clock(frame.time)}] ${frame.path}${frame.confidence !== undefined ? ` (confidence ${frame.confidence})` : ''}`,
      frame.error
        ? `  (could not read: ${frame.error})`
        : frame.text || '  (no text)',
    ].join('\n'),
  )
  const body = blocks.join('\n\n')
  const { inline, path } = await spill(body, call.page.url, call.args.maxChars)
  const header = [
    `Screen text of ${targetLabel(call.target)} on page ${call.args.page}: ${read.frames.length} frame${read.frames.length === 1 ? '' : 's'}, read on this device (${read.engine || 'text recognition'}).`,
    ...noteLines([...call.notes, ...frames.notes]),
    ...(path ? [`Full text saved to ${path}; showing the start.`] : []),
  ]
  return {
    content: [
      {
        type: 'text',
        text: `${header.join('\n')}\n\n${wrapUntrusted(inline, call.page.url)}`,
      },
      ...frames.inline.flatMap((image) => [
        { type: 'text' as const, text: `Frame at ${clock(image.time)}:` },
        { type: 'image' as const, data: image.data, mimeType: 'image/jpeg' },
      ]),
    ],
    structuredContent: {
      engine: read.engine,
      frames: read.frames.map((frame) => ({
        time: frame.time,
        path: frame.path,
        text: frame.text,
        confidence: frame.confidence,
        lines: frame.lines,
        ...(frame.error && { error: frame.error }),
      })),
      ...(path && { path }),
    },
  }
}

// ---------------------------------------------------------------- slides

/** The slide scan of [from, to), reused from this session when it covers it. */
async function slidesFor(
  call: VideoCall,
  range: { from: number; to: number },
): Promise<SlidesOutcome> {
  const item = mediaOf(call, 'finding slides')
  const key = `${call.page.url}\u0000${item.src}\u0000${item.duration}\u0000${call.args.interval ?? ''}\u0000${call.args.language ?? ''}`
  const cached = slideScans.get(key)
  if (
    cached &&
    cached.next === undefined &&
    cached.from <= range.from &&
    cached.to >= range.to
  ) {
    const slides = cached.slides
      .map((slide) => ({
        ...slide,
        appearances: slide.appearances.filter(
          (a) => a.end > range.from && a.start < range.to,
        ),
      }))
      .filter((slide) => slide.appearances.length > 0)
    return {
      ...cached,
      slides,
      notes: [
        ...cached.notes,
        'Reused the slide scan made earlier in this session.',
      ],
    }
  }
  const { session, item: player } = await drivePlayer(call)
  const outcome = await findSlides({
    ctx: call.ctx,
    session,
    item: player,
    from: range.from,
    to: range.to,
    step: call.args.interval,
    maxSlides: call.args.count,
    languages: languagesOf(call),
    budget: call.budget,
  })
  slideScans.set(key, { ...outcome, ...range })
  return outcome
}

function slideLine(slide: Slide): string {
  const times = slide.appearances
    .map((a) => `${clock(a.start)}–${clock(a.end)}`)
    .join(', ')
  const text = slide.text.replace(/\s+/g, ' ').trim()
  return `Slide ${slide.number} [${times}] ${slide.path}\n  ${text ? (text.length > 240 ? `${text.slice(0, 240)} …` : text) : '(no text)'}`
}

export async function slidesResult(call: VideoCall): Promise<ToolResult> {
  const range = rangeOf(call)
  const format = call.args.format ?? 'pdf'
  if (!['pdf', 'pptx', 'both', 'none'].includes(format)) {
    throw new Error('slides format must be pdf, pptx, both or none.')
  }
  const outcome = await slidesFor(call, range)
  const title = call.page.title || 'Video'
  const exported: { pdf?: string; pptx?: string } = {}
  if (outcome.slides.length > 0) {
    if (format === 'pdf' || format === 'both') {
      exported.pdf = await exportSlidesPdf({
        ctx: call.ctx,
        title,
        source: call.page.url,
        slides: outcome.slides,
      })
    }
    if (format === 'pptx' || format === 'both') {
      exported.pptx = await exportSlidesPptx({
        title,
        source: call.page.url,
        slides: outcome.slides,
      })
    }
  }
  const list = outcome.slides.map(slideLine).join('\n')
  const { inline, path } = await spill(list, call.page.url, call.args.maxChars)
  const header = [
    `${outcome.slides.length} slide${outcome.slides.length === 1 ? '' : 's'} in ${targetLabel(call.target)} from ${clock(range.from)} to ${clock(outcome.next ?? range.to)} (checked every ${outcome.step.toFixed(1)} s${outcome.ocr ? ', text read on this device' : ''}).`,
    ...(exported.pdf ? [`PDF: ${exported.pdf}`] : []),
    ...(exported.pptx ? [`PowerPoint: ${exported.pptx}`] : []),
    ...noteLines([...call.notes, ...outcome.notes]),
    ...(path ? [`Full list saved to ${path}; showing the start.`] : []),
  ]
  const hint = continueHint(call, 'slides', outcome.next)
  const pictures: ContentBlock[] = []
  for (const slide of outcome.slides.slice(0, 3)) {
    const image = await inlineImage(slide.path, 360)
    if (image.length) {
      pictures.push({ type: 'text', text: `Slide ${slide.number}:` }, ...image)
    }
  }
  return {
    content: [
      {
        type: 'text',
        text: `${header.join('\n')}${inline ? `\n\n${wrapUntrusted(inline, call.page.url)}` : ''}${hint ? `\n\n${hint}` : ''}`,
      },
      ...pictures,
    ],
    structuredContent: {
      slides: outcome.slides.map(({ signature, ...slide }) => slide),
      ...exported,
      ...(outcome.next !== undefined && { next: outcome.next }),
    },
  }
}

// ---------------------------------------------------------------- chapters

async function transcriptOrNote(
  call: VideoCall,
  range: { from?: number; to?: number },
  problems: string[],
): Promise<TranscriptOutcome | undefined> {
  try {
    return await transcriptFor(call, { ...range, words: true })
  } catch (error) {
    problems.push(
      `Transcript: ${error instanceof Error ? error.message : String(error)}`,
    )
    return undefined
  }
}

function visualSignals(slides: Slide[], ocr: boolean): Signal[] {
  return slides.flatMap((slide) =>
    slide.appearances.map((appearance) => ({
      time: appearance.start,
      kind: ocr && slide.text ? ('slide' as const) : ('scene' as const),
      strength: ocr && slide.text ? 1 : 0.6,
      detail: `slide ${slide.number}${slide.text ? `: ${slide.text.split('\n')[0]?.slice(0, 60)}` : ''}`,
    })),
  )
}

function slideAt(slides: Slide[], time: number): Slide | undefined {
  return slides.find((slide) =>
    slide.appearances.some((a) => a.start <= time + 1 && time + 1 < a.end),
  )
}

export async function chaptersResult(call: VideoCall): Promise<ToolResult> {
  const item = mediaOf(call, 'chapters')
  const duration = durationOf(item)
  if (duration === null) {
    throw new Error(
      'this player has no length (a live stream or not loaded), so it cannot be split into chapters.',
    )
  }
  const from = Math.max(0, call.args.from ?? 0)
  const to = Math.min(duration, call.args.to ?? duration)
  const problems: string[] = []
  const transcript = await transcriptOrNote(
    call,
    { from, to: call.args.to },
    problems,
  )
  let slides: SlidesOutcome | undefined
  if (item.tag === 'video') {
    slides = await slidesFor(call, { from, to }).catch((error: unknown) => {
      problems.push(
        `Pictures: ${error instanceof Error ? error.message : String(error)}`,
      )
      return undefined
    })
  }
  if (!transcript && !slides?.slides.length) {
    throw new Error(`nothing to build chapters from. ${problems.join(' ')}`)
  }
  const lines = transcript?.lines ?? []
  const { chapters, moments } = planChapters({
    from,
    to: transcript?.next ?? to,
    lines,
    visual: slides ? visualSignals(slides.slides, slides.ocr) : [],
    count: call.args.count,
  })
  const enriched = chapters.map((chapter, i) => {
    const slide = slides ? slideAt(slides.slides, chapter.start) : undefined
    return {
      number: i + 1,
      ...chapter,
      ...(slide && {
        frame: slide.path,
        slide: slide.number,
        screenText: slide.text.slice(0, 400),
      }),
    }
  })
  const text = enriched
    .map((chapter) => {
      const why = chapter.signals.length
        ? ` — starts at: ${[...new Set(chapter.signals.map((s) => s.detail ?? s.kind))].slice(0, 3).join('; ')}`
        : ''
      return [
        `Chapter ${chapter.number} [${clock(chapter.start)}–${clock(chapter.end)}]${why}`,
        chapter.keyTerms.length
          ? `  key terms: ${chapter.keyTerms.join(', ')}`
          : '',
        chapter.frame
          ? `  frame: ${chapter.frame}${chapter.screenText ? ` · on screen: ${chapter.screenText.split('\n').slice(0, 2).join(' / ')}` : ''}`
          : '',
        chapter.excerpt ? `  said: ${chapter.excerpt}` : '  said: (no speech)',
      ]
        .filter(Boolean)
        .join('\n')
    })
    .join('\n\n')
  const momentText = moments
    .map(
      (moment) =>
        `[${clock(moment.time)}] ${[...new Set(moment.signals.map((s) => s.detail ?? s.kind))].slice(0, 3).join('; ')} (score ${moment.score})`,
    )
    .join('\n')
  const body = `${text}${momentText ? `\n\nKey moments (all candidate boundaries):\n${momentText}` : ''}`
  const { inline, path } = await spill(body, call.page.url, call.args.maxChars)
  const timeline = await saveJson('video-chapters', {
    url: call.page.url,
    from,
    to,
    chapters: enriched,
    moments,
    transcript: lines.map(({ words, ...line }) => line),
    slides: slides?.slides.map(
      ({ signature, lines: ocrLines, ...slide }) => slide,
    ),
  })
  const header = [
    `${enriched.length} chapter${enriched.length === 1 ? '' : 's'} of ${targetLabel(call.target)} from ${clock(from)} to ${clock(to)}, from ${[
      transcript ? `the transcript (${transcript.source})` : '',
      slides?.slides.length
        ? `${slides.slides.length} slide/scene changes`
        : '',
    ]
      .filter(Boolean)
      .join(
        ' and ',
      )}. Boundaries combine slide and scene changes, pauses in speech and shifts in the words used; write the chapter titles and summary from the excerpts.`,
    `Full timeline (chapters, moments, transcript, slides) as JSON: ${timeline}`,
    ...noteLines([
      ...call.notes,
      ...(transcript?.notes ?? []),
      ...(slides?.notes ?? []),
    ]),
    ...problems.map((problem) => `Problem: ${problem}`),
    ...(path ? [`Full text saved to ${path}; showing the start.`] : []),
  ]
  const hint = continueHint(
    call,
    'chapters',
    earliestNext(transcript?.next, slides?.next),
  )
  return {
    content: [
      {
        type: 'text',
        text: `${header.join('\n')}\n\n${wrapUntrusted(inline, call.page.url)}${hint ? `\n\n${hint}` : ''}`,
      },
    ],
    structuredContent: {
      chapters: enriched.map((chapter) => ({
        ...chapter,
        signals: chapter.signals.map(({ time, kind, strength, detail }) => ({
          time,
          kind,
          strength,
          detail,
        })),
      })),
      moments,
      timeline,
    },
  }
}

// ---------------------------------------------------------------- moment

function momentTime(call: VideoCall): number {
  if (call.args.time === undefined) {
    throw new Error('moment needs `time`, e.g. time="14:05" or time=845.')
  }
  const time = parseTime(call.args.time)
  if (time === undefined) {
    throw new Error(
      `cannot read time "${call.args.time}"; use seconds (845) or a clock time ("14:05", "1:02:05").`,
    )
  }
  const item = call.target.kind === 'media' ? call.target.item : undefined
  const duration = item ? durationOf(item) : null
  if (duration !== null && time > duration) {
    throw new Error(
      `${clock(time)} is past the end of the video (${clock(duration)}).`,
    )
  }
  return time
}

type FrameRead = Awaited<ReturnType<typeof readFrameText>>['frames'][number]

/** The picture at `time` and its screen text, as far as they can be had. */
async function pictureAt(
  call: VideoCall,
  time: number,
  problems: string[],
): Promise<{ frame?: SavedFrame; inline: ContentBlock[]; screen?: FrameRead }> {
  const item = call.target.kind === 'media' ? call.target.item : undefined
  if (item?.tag !== 'video') return { inline: [] }
  try {
    const { session, item: player } = await drivePlayer(call)
    const frames = await captureFrames({
      session,
      item: player,
      options: { at: [time], inline: 1 },
      budget: { remainingMs: () => undefined, expired: () => false },
      signal: call.ctx.signal,
    })
    const frame = frames.frames[0]
    problems.push(...frames.notes.map((note) => `Frame: ${note}`))
    const inline = frames.inline.map((image) => ({
      type: 'image' as const,
      data: image.data,
      mimeType: 'image/jpeg',
    }))
    if (!frame || !screenTextAvailable()) return { frame, inline }
    const read = await readFrameText([frame], {
      languages: languagesOf(call),
      signal: call.ctx.signal,
    })
    return { frame, inline, screen: read.frames[0] }
  } catch (error) {
    problems.push(
      `Frame: ${error instanceof Error ? error.message : String(error)}`,
    )
    return { inline: [] }
  }
}

export async function momentResult(call: VideoCall): Promise<ToolResult> {
  const time = momentTime(call)
  const window = call.args.window ?? 20
  const problems: string[] = []
  const transcript = await transcriptOrNote(
    call,
    { from: Math.max(0, time - window), to: time + window },
    problems,
  )
  let lines: TranscriptLine[] = transcript
    ? linesAround(transcript.lines, time, window, window).lines
    : []
  if (transcript && transcript.kind !== 'speech') lines = mergeLines(lines, 6)
  let translationNote: string | undefined
  if (call.args.translate && lines.length) {
    const translated = await translateLines(
      lines,
      call.args.translate,
      call.args.language,
      call.ctx.signal,
    )
    lines = translated.lines
    translationNote = translated.note
  }
  const current = linesAround(lines, time, 0, 0).current

  const { frame, inline, screen } = await pictureAt(call, time, problems)
  const said = lines
    .map(
      (line) =>
        `${line === current ? '>' : ' '} [${clock(line.start)}] ${line.text}`,
    )
    .join('\n')
  const body = [
    `Said around ${clock(time)} (± ${window} s; > marks the line at that moment):`,
    said || '(no speech in this window)',
    '',
    frame
      ? `Picture at ${clock(frame.time)}: ${frame.path}`
      : 'Picture: none (audio only or not capturable)',
    ...(screen
      ? [`On screen at ${clock(time)}:`, screen.text || '(no text recognized)']
      : frame && !screenTextAvailable()
        ? [
            'On screen: text recognition is not available here; look at the picture.',
          ]
        : []),
  ].join('\n')
  const header = [
    `Moment ${clock(time)} of ${targetLabel(call.target)} on page ${call.args.page}${transcript ? ` (transcript: ${transcript.source})` : ''}.`,
    ...(translationNote ? [`Note: ${translationNote}`] : []),
    ...noteLines([...call.notes, ...(transcript?.notes ?? [])]),
    ...problems.map((problem) => `Problem: ${problem}`),
  ]
  return {
    content: [
      {
        type: 'text',
        text: `${header.join('\n')}\n\n${wrapUntrusted(body, call.page.url)}`,
      },
      ...inline,
    ],
    structuredContent: {
      time,
      lines,
      ...(current && { current }),
      ...(frame && { frame }),
      ...(screen && { screenText: screen.text, screenLines: screen.lines }),
    },
    ...(!transcript && !frame && { isError: true }),
  }
}

// ---------------------------------------------------------------- find

async function findSaid(
  call: VideoCall,
  phrases: string[],
  notes: string[],
  problems: string[],
): Promise<{ hits: SpeechHit[]; next?: number }> {
  const transcript = await transcriptOrNote(
    call,
    { from: call.args.from, to: call.args.to },
    problems,
  )
  if (!transcript) return { hits: [] }
  const hits = searchSpeech(transcript.lines, phrases)
  notes.push(...transcript.notes)
  if (transcript.kind !== 'speech') {
    notes.push(
      'Spoken times come from caption cues (accurate to the cue, a few seconds).',
    )
  } else if (hits.some((hit) => hit.approximate)) {
    notes.push(
      'Some spoken times are per recognized segment; this speech engine gave no word timings.',
    )
  }
  return {
    hits,
    ...(transcript.next !== undefined && { next: transcript.next }),
  }
}

async function findShown(
  call: VideoCall,
  phrases: string[],
  notes: string[],
  problems: string[],
): Promise<{ hits: ScreenHit[]; next?: number }> {
  const item = call.target.kind === 'media' ? call.target.item : undefined
  if (item?.tag !== 'video') return { hits: [] }
  if (!screenTextAvailable()) {
    problems.push(
      'Screen: on-device text recognition is not available here, so shown text cannot be searched.',
    )
    return { hits: [] }
  }
  try {
    const slides = await slidesFor(call, rangeOf(call))
    notes.push(...slides.notes)
    return {
      hits: searchScreen(slides.slides, phrases),
      ...(slides.next !== undefined && { next: slides.next }),
    }
  } catch (error) {
    problems.push(
      `Screen: ${error instanceof Error ? error.message : String(error)}`,
    )
    return { hits: [] }
  }
}

function findLines(
  phrases: string[],
  speechHits: SpeechHit[],
  screenHits: ScreenHit[],
): string[] {
  const lines: string[] = []
  for (const phrase of phrases) {
    const said = speechHits.filter((hit) => hit.phrase === phrase)
    const shown = screenHits.filter((hit) => hit.phrase === phrase)
    lines.push(`"${phrase}": said ${said.length}×, shown ${shown.length}×`)
    const events = [
      ...said.map((hit) => ({
        time: hit.time,
        text: `  [${clock(hit.time)}] said${hit.heard ? ` (heard as "${hit.heard}")` : ''}${hit.approximate ? ' (in the line starting here)' : ''}: ${hit.context}`,
      })),
      ...shown.map((hit) => ({
        time: hit.time,
        text: `  [${clock(hit.time)}–${clock(hit.end)}] shown on slide ${hit.slide}: ${hit.context} (${hit.path})`,
      })),
    ].sort((a, b) => a.time - b.time)
    lines.push(...events.map((event) => event.text))
  }
  return lines
}

export async function findResult(call: VideoCall): Promise<ToolResult> {
  const phrases = (
    Array.isArray(call.args.query) ? call.args.query : [call.args.query ?? '']
  )
    .map((phrase) => phrase.trim())
    .filter(Boolean)
  if (phrases.length === 0) {
    throw new Error('find needs `query`: a word, a phrase or a list of them.')
  }
  const where = call.args.searchIn ?? 'both'
  const problems: string[] = []
  const notes: string[] = []
  const speech =
    where === 'screen'
      ? { hits: [], next: undefined }
      : await findSaid(call, phrases, notes, problems)
  const screen =
    where === 'speech'
      ? { hits: [], next: undefined }
      : await findShown(call, phrases, notes, problems)
  const speechHits = speech.hits
  const screenHits = screen.hits
  const next = earliestNext(speech.next, screen.next)
  const body = findLines(phrases, speechHits, screenHits).join('\n')
  const { inline, path } = await spill(body, call.page.url, call.args.maxChars)
  const header = [
    `Searched ${targetLabel(call.target)} on page ${call.args.page} for ${phrases.map((p) => `"${p}"`).join(', ')} in ${where === 'both' ? 'what is said and shown' : where === 'speech' ? 'what is said' : 'what is shown'}. Words match regardless of case and common endings (explain/explains/explained); spoken words that only sound alike (speech recognition misspells names) are marked "heard as".`,
    ...noteLines([...call.notes, ...notes]),
    ...problems.map((problem) => `Problem: ${problem}`),
    ...(path ? [`Full results saved to ${path}; showing the start.`] : []),
  ]
  const hint = continueHint(call, 'find', next)
  return {
    content: [
      {
        type: 'text',
        text: `${header.join('\n')}\n\n${wrapUntrusted(inline, call.page.url)}${hint ? `\n\n${hint}` : ''}`,
      },
    ],
    structuredContent: {
      said: speechHits,
      shown: screenHits,
      ...(next !== undefined && { next }),
    },
    ...(speechHits.length === 0 &&
      screenHits.length === 0 &&
      problems.length > 0 &&
      where !== 'both' && { isError: true }),
  }
}

// ---------------------------------------------------------------- files

function sizeLabel(bytes: number): string {
  return bytes < 1024 * 1024
    ? `${Math.max(1, Math.round(bytes / 1024))} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function requireRange(
  call: VideoCall,
  what: string,
): { from: number; to: number } {
  if (call.args.from === undefined || call.args.to === undefined) {
    throw new Error(`${what} needs \`from\` and \`to\` (seconds of the video).`)
  }
  return { from: call.args.from, to: call.args.to }
}

export async function clipResult(call: VideoCall): Promise<ToolResult> {
  const item = mediaOf(call, 'cutting a clip')
  const { from, to } = requireRange(call, 'clip')
  const clip = await recordClip({
    ctx: call.ctx,
    drive: () => drivePlayer(call),
    item,
    from,
    to,
    audioOnly: item.tag === 'audio',
    budget: call.budget,
  })
  const duration = durationOf(item)
  const end = duration === null ? to : Math.min(to, duration)
  const short = clip.reached < end - 1
  return {
    content: [
      {
        type: 'text',
        text: [
          `Saved ${clock(clip.from)}–${clock(clip.reached)} of ${targetLabel(call.target)} as ${clip.mimeType} (${sizeLabel(clip.bytes)}): ${clip.path}`,
          ...noteLines([...call.notes, ...clip.notes]),
          ...(short
            ? [
                `To get the rest, call video action="clip" again with from=${Math.floor(clip.reached)}.`,
              ]
            : []),
        ].join('\n'),
      },
    ],
    structuredContent: clip,
  }
}

export async function gifResult(call: VideoCall): Promise<ToolResult> {
  mediaOf(call, 'making a GIF')
  const { from, to } = requireRange(call, 'gif')
  const { session, item } = await drivePlayer(call)
  const gif = await makeGif({
    ctx: call.ctx,
    session,
    item,
    from,
    to,
    fps: call.args.fps ?? 8,
    width: call.args.width ?? 480,
    budget: call.budget,
  })
  return {
    content: [
      {
        type: 'text',
        text: [
          `Saved a GIF of ${clock(gif.from)}–${clock(gif.to)} (${gif.frames} frames at ${gif.fps} fps, ${gif.width}x${gif.height}, ${sizeLabel(gif.bytes)}): ${gif.path}`,
          ...noteLines([...call.notes, ...gif.notes]),
        ].join('\n'),
      },
    ],
    structuredContent: gif,
  }
}

export async function audioResult(call: VideoCall): Promise<ToolResult> {
  const item = mediaOf(call, 'saving audio')
  const format = call.args.format ?? 'wav'
  if (format !== 'wav' && format !== 'm4a') {
    throw new Error('audio format must be wav or m4a.')
  }
  const saved = await saveAudio({
    ctx: call.ctx,
    session: call.session,
    item,
    drive: () => drivePlayer(call),
    from: Math.max(0, call.args.from ?? 0),
    to: call.args.to ?? null,
    format,
    budget: call.budget,
  })
  const wanted = call.args.to ?? durationOf(item)
  const short = wanted !== null && saved.reached < wanted - 1
  return {
    content: [
      {
        type: 'text',
        text: [
          `Saved the audio ${clock(saved.from)}–${clock(saved.reached)} of ${targetLabel(call.target)} as ${saved.format.toUpperCase()} (${saved.sampleRate} Hz, ${saved.channels === 2 ? 'stereo' : 'mono'}, ${sizeLabel(saved.bytes)}, ${saved.method}): ${saved.path}`,
          ...noteLines([...call.notes, ...saved.notes]),
          ...(short
            ? [
                `To get the rest, call video action="audio" again with from=${Math.floor(saved.reached)}.`,
              ]
            : []),
        ].join('\n'),
      },
    ],
    structuredContent: saved,
  }
}
