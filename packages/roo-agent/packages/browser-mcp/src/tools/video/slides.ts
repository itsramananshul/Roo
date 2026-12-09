import { readFile } from 'node:fs/promises'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import PptxGenJS from 'pptxgenjs'
import type { CallBudget } from '../call-budget'
import { escapeHtml, renderHtmlToPdf } from '../document-pdf'
import type { ToolContext } from '../framework'
import { writeNamedToolOutputFile } from '../output-file'
import { clock } from './captions'
import {
  captureFrames,
  changedShare,
  FRAME_LIMITS,
  type SavedFrame,
  type SignatureSample,
  scanSignatures,
  signatureDistance,
} from './frames'
import type { MediaItem } from './media'
import type { ScreenTextLine } from './native'
import { readFrameText, screenTextAvailable } from './screen-text'
import { textContainment, textSimilarity } from './text-match'

/**
 * `video` slides: one picture per slide of a lecture or talk, with its text.
 *
 *   scan     luma signatures on a 32x18 grid every `step` seconds (no image
 *            leaves the page), so a new bullet or a changed formula shows
 *   segment  a slide change is a cut (many cells changed) or a drift away
 *            from the segment's first frame; segments shorter than the dwell
 *            time are transitions and are dropped
 *   capture  the last frame of each segment (its final, fully built state)
 *   read     on-device text recognition of each picture
 *   dedupe   a slide that only grew (bullets appearing) replaces the one
 *            before it; going back to an earlier slide adds an appearance to
 *            it instead of a new slide
 *   export   PDF (and PPTX) with each picture, its text and its times
 */

export const SLIDE_LIMITS = {
  GRID: { width: 32, height: 18 },
  /** Most signature samples per call. */
  MAX_SAMPLES: 400,
  DEFAULT_STEP: 2,
  MIN_DWELL: 1.5,
  /** Share of cells that must change for a cut. */
  CUT_SHARE: 0.02,
  /** Mean luma change from the segment's first frame that counts as drift. */
  DRIFT_MEAN: 10,
  /** Same slide when shown again: picture this close and text this similar. */
  REVISIT_DISTANCE: 14,
  REVISIT_TEXT: 0.85,
  /** A build-up step keeps this much of the previous slide's text. */
  BUILD_TEXT: 0.9,
  BUILD_DISTANCE: 40,
} as const

export interface SlideSegment {
  start: number
  end: number
  /** The time whose frame stands for the segment (its settled final state). */
  frameTime: number
  signature: number[]
}

/** Candidate times to sample, every `step` seconds within the budgeted count. */
export function slideSampleTimes(input: {
  from: number
  to: number
  step?: number
}): { times: number[]; step: number } {
  const span = Math.max(0, input.to - input.from)
  const step = Math.max(
    input.step ?? SLIDE_LIMITS.DEFAULT_STEP,
    span / SLIDE_LIMITS.MAX_SAMPLES,
    0.5,
  )
  const times: number[] = []
  const edge = Math.min(0.05, span / 10)
  for (let t = input.from + Math.min(edge, step / 2); t < input.to; t += step) {
    times.push(Math.round(t * 1000) / 1000)
  }
  return { times, step }
}

/** Splits signature samples into stable segments (slides, or scenes). */
export function segmentSlides(
  samples: SignatureSample[],
  options: { end: number; minDwell?: number },
): SlideSegment[] {
  const minDwell = options.minDwell ?? SLIDE_LIMITS.MIN_DWELL
  const raw: { start: number; members: SignatureSample[] }[] = []
  for (const sample of samples) {
    const current = raw[raw.length - 1]
    const previous = current?.members[current.members.length - 1]
    const first = current?.members[0]
    const cut =
      !previous ||
      changedShare(previous.signature, sample.signature) >=
        SLIDE_LIMITS.CUT_SHARE
    const drift =
      first !== undefined &&
      signatureDistance(first.signature, sample.signature) >=
        SLIDE_LIMITS.DRIFT_MEAN
    if (!current || cut || drift) {
      raw.push({ start: sample.time, members: [sample] })
    } else {
      current.members.push(sample)
    }
  }
  const segments: SlideSegment[] = []
  // A short opening (a fade-in) has nothing before it to join: the next
  // segment starts there instead.
  let carriedStart: number | undefined
  raw.forEach((segment, i) => {
    const end = raw[i + 1]?.start ?? options.end
    const last = segment.members[segment.members.length - 1] as SignatureSample
    // A transition or a flash: too short to be a slide.
    if (end - segment.start < minDwell && raw.length > 1) {
      const before = segments[segments.length - 1]
      if (before) before.end = end
      else carriedStart ??= segment.start
      return
    }
    segments.push({
      start: carriedStart ?? segment.start,
      end,
      frameTime: last.time,
      signature: last.signature,
    })
    carriedStart = undefined
  })
  return segments
}

export interface Slide {
  number: number
  /** When it was first shown, and until when (first appearance). */
  start: number
  end: number
  /** Every [start, end) it was on screen, revisits included. */
  appearances: { start: number; end: number }[]
  frameTime: number
  path: string
  width: number
  height: number
  text: string
  lines: ScreenTextLine[]
  confidence?: number
  signature: number[]
}

type SlideCandidate = Omit<Slide, 'number' | 'appearances'>

/**
 * Merges build-up steps into their final state and revisits into the slide
 * they repeat. Input is in time order; output keeps first-appearance order.
 */
export function dedupeSlides(candidates: SlideCandidate[]): Slide[] {
  const slides: Slide[] = []
  for (const candidate of candidates) {
    const previous = slides[slides.length - 1]
    if (previous) {
      const grew =
        textContainment(previous.text, candidate.text) >=
          SLIDE_LIMITS.BUILD_TEXT &&
        candidate.text.length >= previous.text.length &&
        signatureDistance(previous.signature, candidate.signature) <
          SLIDE_LIMITS.BUILD_DISTANCE &&
        (previous.text.trim() !== '' ||
          signatureDistance(previous.signature, candidate.signature) <
            SLIDE_LIMITS.REVISIT_DISTANCE)
      const lastAppearance = previous.appearances[
        previous.appearances.length - 1
      ] as { start: number; end: number }
      if (grew && lastAppearance.end >= candidate.start - 0.01) {
        // Same slide, more of it shown: keep the fuller picture.
        const { start } = previous
        Object.assign(previous, candidate, {
          start,
          end: candidate.end,
          number: previous.number,
          appearances: previous.appearances,
        })
        lastAppearance.end = candidate.end
        continue
      }
    }
    const revisit = slides.find(
      (slide) =>
        signatureDistance(slide.signature, candidate.signature) <
          SLIDE_LIMITS.REVISIT_DISTANCE &&
        textSimilarity(slide.text, candidate.text) >= SLIDE_LIMITS.REVISIT_TEXT,
    )
    if (revisit) {
      revisit.appearances.push({ start: candidate.start, end: candidate.end })
      continue
    }
    slides.push({
      ...candidate,
      number: slides.length + 1,
      appearances: [{ start: candidate.start, end: candidate.end }],
    })
  }
  return slides
}

export interface SlidesOutcome {
  slides: Slide[]
  notes: string[]
  /** Media time to continue scanning from, when the call stopped early. */
  next?: number
  step: number
  ocr: boolean
}

/** Scans [from, to) of a video for slides, captures and reads each one. */
export async function findSlides(input: {
  ctx: ToolContext
  session: ProtocolApi
  item: MediaItem
  from: number
  to: number
  step?: number
  maxSlides?: number
  languages?: string[]
  budget: CallBudget
}): Promise<SlidesOutcome> {
  const { ctx, session, item, budget } = input
  const notes: string[] = []
  const { times, step } = slideSampleTimes({
    from: input.from,
    to: input.to,
    step: input.step,
  })
  const scan = await scanSignatures({
    session,
    item,
    times,
    grid: SLIDE_LIMITS.GRID,
    budget,
    signal: ctx.signal,
  })
  notes.push(...scan.notes)
  const scannedTo =
    scan.remaining.length > 0 ? (scan.remaining[0] as number) : input.to
  let segments = segmentSlides(scan.samples, {
    end: scannedTo,
    minDwell: Math.max(SLIDE_LIMITS.MIN_DWELL, step * 0.75),
  })
  const most = Math.min(
    input.maxSlides ?? FRAME_LIMITS.MAX_FRAMES,
    FRAME_LIMITS.MAX_FRAMES,
  )
  let next = scan.remaining.length > 0 ? scannedTo : undefined
  if (segments.length > most) {
    const cut = segments[most] as SlideSegment
    notes.push(
      `More than ${most} picture changes; kept the first ${most}. Continue with from=${Math.floor(cut.start)}.`,
    )
    next = cut.start
    segments = segments.slice(0, most)
  }
  if (segments.length === 0)
    return {
      slides: [],
      notes,
      step,
      ocr: false,
      ...(next !== undefined && { next }),
    }

  const frames = await captureFrames({
    session,
    item,
    options: { at: segments.map((segment) => segment.frameTime), inline: 0 },
    // The scan has used the budget; the stills are few and must not be cut.
    budget: { remainingMs: () => undefined, expired: () => false },
    signal: ctx.signal,
  })
  notes.push(...frames.notes)
  const byTime = (time: number): SavedFrame | undefined =>
    frames.frames.reduce<SavedFrame | undefined>(
      (best, frame) =>
        !best || Math.abs(frame.time - time) < Math.abs(best.time - time)
          ? frame
          : best,
      undefined,
    )

  const ocr = screenTextAvailable()
  const texts = new Map<
    string,
    Awaited<ReturnType<typeof readFrameText>>['frames'][number]
  >()
  if (ocr && frames.frames.length > 0) {
    const read = await readFrameText(frames.frames, {
      languages: input.languages,
      signal: ctx.signal,
    })
    for (const frame of read.frames) texts.set(frame.path, frame)
  } else if (!ocr) {
    notes.push(
      'On-device text recognition is not available here, so slides are matched by picture only and carry no text.',
    )
  }

  const candidates: SlideCandidate[] = []
  for (const segment of segments) {
    const frame = byTime(segment.frameTime)
    if (!frame) continue
    const read = texts.get(frame.path)
    candidates.push({
      start: segment.start,
      end: segment.end,
      frameTime: frame.time,
      path: frame.path,
      width: frame.width,
      height: frame.height,
      text: read?.text ?? '',
      lines: read?.lines ?? [],
      ...(read?.confidence !== undefined && { confidence: read.confidence }),
      signature: segment.signature,
    })
  }
  return {
    slides: dedupeSlides(candidates),
    notes,
    step,
    ocr,
    ...(next !== undefined && { next }),
  }
}

function slideTimes(slide: Slide): string {
  return slide.appearances
    .map((range) => `${clock(range.start)}–${clock(range.end)}`)
    .join(', ')
}

/** The slides as a printable HTML document: picture, times and text per page. */
export async function slidesHtml(input: {
  title: string
  source: string
  slides: Slide[]
}): Promise<string> {
  const pages: string[] = []
  for (const slide of input.slides) {
    const data = (await readFile(slide.path)).toString('base64')
    pages.push(`<section class="slide">
  <header><span class="n">Slide ${slide.number}</span><span class="t">${escapeHtml(slideTimes(slide))}</span></header>
  <img src="data:image/jpeg;base64,${data}" alt="Slide ${slide.number}">
  ${slide.text ? `<pre>${escapeHtml(slide.text)}</pre>` : '<p class="none">No text recognized on this slide.</p>'}
</section>`)
  }
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${escapeHtml(input.title)}</title>
<style>
  @page { margin: 0.4in; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #111; margin: 0; }
  .cover { page-break-after: always; padding-top: 2in; }
  .cover h1 { font-size: 28pt; margin: 0 0 12pt; }
  .cover p { color: #555; font-size: 11pt; word-break: break-all; }
  .slide { page-break-after: always; }
  .slide:last-child { page-break-after: auto; }
  header { display: flex; justify-content: space-between; font-size: 10pt; color: #555; margin-bottom: 6pt; }
  header .n { font-weight: 600; color: #111; }
  img { display: block; max-width: 100%; max-height: 4.6in; margin: 0 auto 8pt; border: 1px solid #ddd; }
  pre { white-space: pre-wrap; font: 10pt/1.35 ui-monospace, Menlo, monospace; background: #f6f6f6; padding: 6pt 8pt; margin: 0; }
  .none { color: #888; font-size: 10pt; }
</style></head><body>
<section class="cover"><h1>${escapeHtml(input.title)}</h1><p>${input.slides.length} slide${input.slides.length === 1 ? '' : 's'} from ${escapeHtml(input.source)}</p></section>
${pages.join('\n')}
</body></html>`
}

export async function exportSlidesPdf(input: {
  ctx: ToolContext
  title: string
  source: string
  slides: Slide[]
}): Promise<string> {
  const html = await slidesHtml(input)
  const bytes = await renderHtmlToPdf(input.ctx, html, {
    paperSize: 'letter',
    landscape: true,
  })
  return writeNamedToolOutputFile({
    filename: `${input.title} slides`,
    extension: 'pdf',
    content: bytes,
  })
}

/** A deck with one picture slide per slide; its text and times are the speaker notes. */
export async function exportSlidesPptx(input: {
  title: string
  source: string
  slides: Slide[]
}): Promise<string> {
  const pptx = new PptxGenJS()
  pptx.layout = 'LAYOUT_16x9'
  pptx.title = input.title
  const cover = pptx.addSlide()
  cover.addText(input.title, {
    x: 0.6,
    y: 1.8,
    w: 8.8,
    h: 1.2,
    fontSize: 32,
    bold: true,
    color: '111827',
  })
  cover.addText(`${input.slides.length} slides from ${input.source}`, {
    x: 0.6,
    y: 3.0,
    w: 8.8,
    h: 0.8,
    fontSize: 14,
    color: '6B7280',
  })
  for (const slide of input.slides) {
    const page = pptx.addSlide()
    const data = (await readFile(slide.path)).toString('base64')
    // Fit the picture in 10 x 5.0 in above a caption line.
    const ratio =
      slide.width && slide.height ? slide.width / slide.height : 16 / 9
    const maxW = 9.6
    const maxH = 4.85
    const w = Math.min(maxW, maxH * ratio)
    const h = w / ratio
    page.addImage({
      data: `image/jpeg;base64,${data}`,
      x: (10 - w) / 2,
      y: 0.15,
      w,
      h,
    })
    page.addText(`Slide ${slide.number} · ${slideTimes(slide)}`, {
      x: 0.2,
      y: 5.1,
      w: 9.6,
      h: 0.35,
      fontSize: 10,
      color: '6B7280',
    })
    page.addNotes(
      `${slideTimes(slide)}\n\n${slide.text || '(no text recognized)'}`,
    )
  }
  const data = (await pptx.write({ outputType: 'nodebuffer' })) as Buffer
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data as Uint8Array)
  return writeNamedToolOutputFile({
    filename: `${input.title} slides`,
    extension: 'pptx',
    content: bytes,
  })
}
