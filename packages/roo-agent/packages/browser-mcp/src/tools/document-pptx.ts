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
    'Create a PowerPoint (.pptx) presentation and save it as a file, returning its path. Give a deck title and one entry per slide with a heading and bullets; a title slide is generated from the title, and speaker notes are supported.',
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
    cover.addText(xmlSafeText(args.title), {
      ...rtlOptions(args.title),
      x: 0.9,
      y: 1.9,
      w: 8.2,
      h: 1.4,
      fontSize: 40,
      bold: true,
      color: TITLE_COLOR,
      valign: 'bottom',
    })
    if (args.subtitle) {
      cover.addText(xmlSafeText(args.subtitle), {
        ...rtlOptions(args.subtitle),
        x: 0.9,
        y: 3.35,
        w: 8.2,
        h: 0.8,
        fontSize: 18,
        color: MUTED_COLOR,
        valign: 'top',
      })
    }

    for (const [index, slide] of args.slides.entries()) {
      const current = pptx.addSlide()
      current.background = { color: 'FFFFFF' }
      current.addText(xmlSafeText(slide.title), {
        ...rtlOptions(slide.title),
        x: 0.6,
        y: 0.4,
        w: 8.8,
        h: 0.9,
        fontSize: 28,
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
      if (slide.bullets?.length) {
        const bulletsRtl = slide.bullets.some((text) => isRightToLeftText(text))
        current.addText(
          slide.bullets.map((text) => ({
            text: xmlSafeText(text),
            options: {
              bullet: true,
              breakLine: true,
              ...rtlOptions(text),
              align: isRightToLeftText(text)
                ? ('right' as const)
                : ('left' as const),
            },
          })),
          {
            ...(bulletsRtl ? { rtlMode: true, align: 'right' as const } : {}),
            x: 0.65,
            y: 1.55,
            w: 8.7,
            h: 3.55,
            fontSize: 18,
            color: BODY_COLOR,
            valign: 'top',
            lineSpacingMultiple: 1.2,
          },
        )
      }
      if (slide.notes) current.addNotes(xmlSafeText(slide.notes))
      current.addText(String(index + 1), {
        x: 9.1,
        y: 5.05,
        w: 0.6,
        h: 0.3,
        fontSize: 10,
        color: MUTED_COLOR,
        align: 'right',
      })
    }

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
      `Saved the presentation (${args.slides.length + 1} slides, ${bytes.length} bytes) to: ${path}`,
      {
        filename: path.split(/[\\/]/).pop() ?? path,
        path,
        bytes: bytes.length,
        slides: args.slides.length + 1,
      },
    )
  },
})
