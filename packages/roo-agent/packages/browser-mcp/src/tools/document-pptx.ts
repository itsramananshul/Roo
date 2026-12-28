import JSZip from 'jszip'
import PptxGenJS from 'pptxgenjs'
import { z } from 'zod/v4'
import { defineTool, textResult } from './framework'
import { writeNamedToolOutputFile } from './output-file'
import { isRightToLeftText } from './text-direction'

/**
 * Builds a PowerPoint deck from a title and slide bullets. Slides are plain
 * text on purpose: the tool takes structured content, so generating a .pptx
 * binary is the only thing it needs to own, and the model never hand-writes
 * Office XML.
 */

const ACCENT_COLOR = '1F2937'
const TITLE_COLOR = '111827'
const BODY_COLOR = '374151'
const MUTED_COLOR = '6B7280'

/**
 * XML 1.0 does not allow most control characters, and PptxGenJS writes text
 * as given. PowerPoint uses a vertical tab for a soft line break, so turn that
 * into a line break and drop the rest.
 */
function xmlSafeText(value: string): string {
  let result = ''
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (code === 0x0b) {
      result += '\n'
    } else if (
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      (code >= 0x20 && code <= 0xd7ff) ||
      (code >= 0xe000 && code <= 0xfffd) ||
      (code >= 0x10000 && code <= 0x10ffff)
    ) {
      result += character
    }
  }
  return result
}

const BULLET_FONT_MAX = 18
/** Smaller text cannot be read in a room; what does not fit goes on a further slide. */
const BULLET_FONT_MIN = 12
const BULLET_BOX_WIDTH_IN = 8.7
const BULLET_BOX_HEIGHT_IN = 3.45
const BULLET_INDENT_IN = 0.25
const TITLE_FONT_MAX = 28
const TITLE_FONT_MIN = 12
const TITLE_BOX_WIDTH_IN = 8.8
const TITLE_BOX_HEIGHT_IN = 0.88
const LINE_SPACING = 1.2
/** The deck title stands on its bottom edge and grows upwards, the subtitle down. */
const COVER_BOX_WIDTH_IN = 8
const DECK_TITLE_BOX_HEIGHT_IN = 2.7
const DECK_TITLE_FONT_MAX = 40
const DECK_TITLE_FONT_MIN = 18
const SUBTITLE_BOX_HEIGHT_IN = 1.6
const SUBTITLE_FONT_MAX = 18
const SUBTITLE_FONT_MIN = 12
const CONTINUED = ' (continued)'

/** Characters that are about as wide as they are high. */
const WIDE_CHARACTER =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uff60]/gu

/** Length in average Latin characters; wide ones count as two, capitals as 1.35. */
function shownLength(word: string): number {
  const wide = word.match(WIDE_CHARACTER)?.length ?? 0
  const capitals = word.match(/\p{Lu}/gu)?.length ?? 0
  return word.length + wide + capitals * 0.35
}

/**
 * Estimated wrapped lines of text in a box. Proportional fonts vary, so a
 * plain character width keeps this a safe approximation.
 */
function wrappedLineCount(
  text: string,
  fontSize: number,
  widthIn: number,
  indentIn: number,
  charWidthFactor: number,
): number {
  const width = (widthIn - indentIn) * 72
  const charWidth = fontSize * charWidthFactor
  let lines = 0
  for (const paragraph of text.split(/\r\n?|\n/)) {
    let count = 1
    let used = 0
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const wordWidth = shownLength(word) * charWidth
      if (used === 0 || used + charWidth + wordWidth <= width) {
        used = used === 0 ? wordWidth : used + charWidth + wordWidth
      } else {
        count += 1
        used = wordWidth
      }
      if (used > width) {
        const over = Math.ceil(used / width) - 1
        count += over
        used -= over * width
      }
    }
    lines += count
  }
  return Math.max(1, lines)
}

/** More than this never fits on one slide at a readable size. */
const MAX_SLIDE_CHARS = 5000

/**
 * Cuts text where `fits` ends, between words if there are any. The first part
 * is never empty, so cutting again and again comes to an end.
 */
function cutToFit(
  text: string,
  fits: (part: string) => boolean,
): [part: string, rest: string] {
  const ends = Array.from(
    new Intl.Segmenter().segment(text.slice(0, MAX_SLIDE_CHARS)),
    ({ index, segment }) => index + segment.length,
  )
  let low = 0
  let high = ends.length - 1
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (fits(text.slice(0, ends[middle]))) low = middle
    else high = middle - 1
  }
  let end = ends[low] ?? text.length
  const space = text.slice(0, end + 1).search(/\s\S*$/)
  // Text without spaces between words (Chinese, Japanese) is cut anywhere.
  if (space > end / 2) end = space
  return [text.slice(0, end).trimEnd(), text.slice(end).trimStart()]
}

interface TextBox {
  widthIn: number
  heightIn: number
  fontMax: number
  fontMin: number
}

const HEADING_BOX: TextBox = {
  widthIn: TITLE_BOX_WIDTH_IN,
  heightIn: TITLE_BOX_HEIGHT_IN,
  fontMax: TITLE_FONT_MAX,
  fontMin: TITLE_FONT_MIN,
}
const DECK_TITLE_BOX: TextBox = {
  widthIn: COVER_BOX_WIDTH_IN,
  heightIn: DECK_TITLE_BOX_HEIGHT_IN,
  fontMax: DECK_TITLE_FONT_MAX,
  fontMin: DECK_TITLE_FONT_MIN,
}
const SUBTITLE_BOX: TextBox = {
  widthIn: COVER_BOX_WIDTH_IN,
  heightIn: SUBTITLE_BOX_HEIGHT_IN,
  fontMax: SUBTITLE_FONT_MAX,
  fontMin: SUBTITLE_FONT_MIN,
}

/**
 * Text at the largest size that fits its box. What does not fit at the
 * smallest one is cut off with "…" and returned as `rest`.
 */
function fitText(
  text: string,
  box: TextBox,
  suffix = '',
): { text: string; fontSize: number; rest: string } {
  const fits = (part: string, fontSize: number) => {
    const lines = wrappedLineCount(part, fontSize, box.widthIn, 0, 0.55)
    return (lines * fontSize * 1.2) / 72 <= box.heightIn
  }
  for (let fontSize = box.fontMax; fontSize >= box.fontMin; fontSize--) {
    if (fits(text + suffix, fontSize)) {
      return { text: text + suffix, fontSize, rest: '' }
    }
  }
  const [part, rest] = cutToFit(text, (each) =>
    fits(`${each}…${suffix}`, box.fontMin),
  )
  return { text: `${part}…${suffix}`, fontSize: box.fontMin, rest }
}

interface Paragraph {
  text: string
  /** Off for text that goes on from a heading or from the slide before. */
  bullet: boolean
}

/** Spreads paragraphs over as many slide bodies as they need at a font size. */
function pagesAt(paragraphs: Paragraph[], fontSize: number): Paragraph[][] {
  const maxLines = Math.floor(
    (BULLET_BOX_HEIGHT_IN * 72) / (fontSize * LINE_SPACING * 1.2),
  )
  const linesOf = (text: string) =>
    wrappedLineCount(text, fontSize, BULLET_BOX_WIDTH_IN, BULLET_INDENT_IN, 0.5)
  const pages: Paragraph[][] = [[]]
  let left = maxLines
  const nextPage = () => {
    pages.push([])
    left = maxLines
  }
  for (const paragraph of paragraphs) {
    let { text, bullet } = paragraph
    let lines = linesOf(text)
    // One that fits on a slide of its own stays whole.
    if (lines > left && (lines <= maxLines || left < 3)) nextPage()
    while (lines > left) {
      const room = left
      const [part, rest] = cutToFit(text, (each) => linesOf(each) <= room)
      pages.at(-1)?.push({ text: part, bullet })
      nextPage()
      text = rest
      bullet = false
      lines = linesOf(text)
    }
    if (!text) continue
    pages.at(-1)?.push({ text, bullet })
    left -= lines
  }
  return pages.filter((page, index) => index === 0 || page.length > 0)
}

/** The fewest slides that hold the text, at the largest size that allows. */
function bodyPages(paragraphs: Paragraph[]): {
  pages: Paragraph[][]
  fontSize: number
} {
  const fewest = pagesAt(paragraphs, BULLET_FONT_MIN)
  for (let fontSize = BULLET_FONT_MAX; fontSize > BULLET_FONT_MIN; fontSize--) {
    const pages = pagesAt(paragraphs, fontSize)
    if (pages.length === fewest.length) return { pages, fontSize }
  }
  return { pages: fewest, fontSize: BULLET_FONT_MIN }
}

const slideInput = z
  .object({
    title: z.string().min(1).describe('Slide heading.'),
    bullets: z
      .array(z.string().min(1))
      .max(12)
      .optional()
      .describe('Bullet points for the slide, one per line.'),
    notes: z.string().optional().describe('Speaker notes.'),
  })
  .strict()

/** PptxGenJS always writes rtlCol="0"; turn it on for text bodies with RTL paragraphs. */
async function withRtlColumns(bytes: Buffer): Promise<Buffer> {
  const zip = await JSZip.loadAsync(bytes)
  let changed = false
  for (const [name, file] of Object.entries(zip.files)) {
    if (
      !/^ppt\/(?:slides\/slide|notesSlides\/notesSlide)\d+\.xml$/.test(name)
    ) {
      continue
    }
    const xml = await file.async('string')
    const updated = xml.replace(/<p:txBody>[\s\S]*?<\/p:txBody>/g, (body) =>
      body.includes('rtl="1"')
        ? body.replace(/rtlCol="0"/g, 'rtlCol="1"')
        : body,
    )
    if (updated !== xml) {
      zip.file(name, updated)
      changed = true
    }
  }
  if (!changed) return bytes
  return (await zip.generateAsync({ type: 'nodebuffer' })) as Buffer
}

export const document_pptx = defineTool({
  name: 'document_pptx',
  description:
    'Create a PowerPoint (.pptx) presentation and save it as a file, returning its path. Give a deck title and one entry per slide with a heading and bullets; a title slide is generated from the title, and speaker notes are supported. Text that does not fit on a slide goes on on a further slide with the same heading.',
  input: z
    .object({
      title: z
        .string()
        .min(1)
        .describe('Deck title, shown on the title slide.'),
      subtitle: z
        .string()
        .optional()
        .describe('Subtitle under the deck title.'),
      filename: z
        .string()
        .min(1)
        .max(120)
        .optional()
        .describe(
          'File name without the extension, e.g. "quarterly-review". Defaults to the deck title.',
        ),
      slides: z.array(slideInput).min(1).max(80),
    })
    .strict(),
  annotations: { title: 'Create a PowerPoint deck', readOnlyHint: true },
  handler: async (args) => {
    const pptx = new PptxGenJS()
    pptx.layout = 'LAYOUT_16x9'
    pptx.title = xmlSafeText(args.title)
    const hasRtl =
      isRightToLeftText(args.title) ||
      (args.subtitle !== undefined && isRightToLeftText(args.subtitle)) ||
      args.slides.some(
        (slide) =>
          isRightToLeftText(slide.title) ||
          (slide.bullets ?? []).some((text) => isRightToLeftText(text)),
      )
    pptx.rtlMode = hasRtl
    const rtlOptions = (text: string) =>
      isRightToLeftText(text) ? { rtlMode: true, align: 'right' as const } : {}

    const cover = pptx.addSlide()
    cover.background = { color: 'FFFFFF' }
    cover.addShape(pptx.ShapeType.rect, {
      x: 0,
      y: 0,
      w: 0.22,
      h: '100%',
      fill: { color: ACCENT_COLOR },
    })
    const deckTitle = fitText(xmlSafeText(args.title), DECK_TITLE_BOX)
    cover.addText(deckTitle.text, {
      ...rtlOptions(args.title),
      x: 0.9,
      y: 0.5,
      w: 8.2,
      h: 2.8,
      fontSize: deckTitle.fontSize,
      bold: true,
      color: TITLE_COLOR,
      valign: 'bottom',
    })
    const subtitle = fitText(xmlSafeText(args.subtitle ?? ''), SUBTITLE_BOX)
    if (args.subtitle) {
      cover.addText(subtitle.text, {
        ...rtlOptions(args.subtitle),
        x: 0.9,
        y: 3.35,
        w: 8.2,
        h: 1.7,
        fontSize: subtitle.fontSize,
        color: MUTED_COLOR,
        valign: 'top',
      })
    }

    let slideCount = 0
    const addSlide = (
      title: string,
      suffix: string,
      paragraphs: Paragraph[],
      fontSize: number,
    ) => {
      const current = pptx.addSlide()
      slideCount += 1
      current.background = { color: 'FFFFFF' }
      const heading = fitText(title, HEADING_BOX, suffix)
      current.addText(heading.text, {
        ...rtlOptions(title),
        x: 0.6,
        y: 0.4,
        w: 8.8,
        h: 0.9,
        fontSize: heading.fontSize,
        bold: true,
        color: TITLE_COLOR,
        valign: 'middle',
      })
      current.addShape(pptx.ShapeType.rect, {
        x: 0.62,
        y: 1.32,
        w: 1.1,
        h: 0.06,
        fill: { color: ACCENT_COLOR },
      })
      if (paragraphs.length > 0) {
        const bodyRtl = paragraphs.some(({ text }) => isRightToLeftText(text))
        current.addText(
          paragraphs.map(({ text, bullet }) => ({
            text,
            options: {
              bullet,
              breakLine: true,
              ...rtlOptions(text),
              align: isRightToLeftText(text)
                ? ('right' as const)
                : ('left' as const),
            },
          })),
          {
            ...(bodyRtl ? { rtlMode: true, align: 'right' as const } : {}),
            x: 0.65,
            y: 1.55,
            w: 8.7,
            h: 3.55,
            fontSize,
            color: BODY_COLOR,
            valign: 'top',
            lineSpacingMultiple: LINE_SPACING,
          },
        )
      }
      current.addText(String(slideCount), {
        x: 9.1,
        y: 5.05,
        w: 0.6,
        h: 0.3,
        fontSize: 10,
        color: MUTED_COLOR,
        align: 'right',
      })
      return current
    }

    const coverRest = [deckTitle.rest, subtitle.rest]
      .filter(Boolean)
      .map((text) => ({ text, bullet: false }))
    if (coverRest.length > 0) {
      const { pages, fontSize } = bodyPages(coverRest)
      for (const page of pages) {
        addSlide(xmlSafeText(args.title), CONTINUED, page, fontSize)
      }
    }
    for (const slide of args.slides) {
      const title = xmlSafeText(slide.title)
      const { rest } = fitText(title, HEADING_BOX)
      const { pages, fontSize } = bodyPages([
        ...(rest ? [{ text: rest, bullet: false }] : []),
        ...(slide.bullets ?? []).map((text) => ({
          text: xmlSafeText(text),
          bullet: true,
        })),
      ])
      pages.forEach((page, index) => {
        const added = addSlide(
          title,
          index > 0 ? CONTINUED : '',
          page,
          fontSize,
        )
        if (index === 0 && slide.notes) added.addNotes(xmlSafeText(slide.notes))
      })
    }
    const furtherSlides = slideCount - args.slides.length

    const data = (await pptx.write({
      outputType: 'nodebuffer',
    })) as Buffer
    const written = Buffer.isBuffer(data)
      ? data
      : Buffer.from(data as Uint8Array)
    const bytes = await withRtlColumns(written)
    const path = await writeNamedToolOutputFile({
      filename: args.filename ?? args.title,
      extension: 'pptx',
      content: bytes,
    })
    return textResult(
      `Saved the presentation (${slideCount + 1} slides, ${bytes.length} bytes) to: ${path}${
        furtherSlides > 0
          ? `\n${furtherSlides} slide(s) marked "(continued)" were added for text that did not fit at a readable size.`
          : ''
      }`,
      {
        filename: path.split(/[\\/]/).pop() ?? path,
        path,
        bytes: bytes.length,
        slides: slideCount + 1,
      },
    )
  },
})
