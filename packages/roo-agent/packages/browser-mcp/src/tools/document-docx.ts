import {
  AlignmentType,
  Document,
  ExternalHyperlink,
  HeadingLevel,
  LevelFormat,
  Packer,
  PageBreak,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from 'docx'
import { z } from 'zod/v4'
import { defineTool, errorResult, textResult } from './framework'
import {
  type DocBlock,
  type InlineRun,
  type ListBlock,
  parseInline,
  parseMarkdownBlocks,
} from './markdown-blocks'
import { writeNamedToolOutputFile } from './output-file'
import { isRightToLeftText, textDirection } from './text-direction'

/**
 * Builds a Word (.docx) document from structured blocks and/or Markdown. Like
 * document_pptx, the model supplies content only and this tool owns the
 * binary format, so no Office XML is ever hand-written.
 */

const NUMBERING_REFERENCE = 'roo-numbered'
const MONO_FONT = 'Consolas'
const HEADINGS = [
  HeadingLevel.HEADING_1,
  HeadingLevel.HEADING_2,
  HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4,
  HeadingLevel.HEADING_5,
  HeadingLevel.HEADING_6,
] as const

// Flat (not discriminated-union) block schema: some providers reject nested
// anyOf JSON Schema. Required fields per type are checked in toDocBlocks.
const blockInput = z
  .object({
    type: z.enum([
      'heading',
      'paragraph',
      'bullets',
      'numbered',
      'table',
      'code',
      'quote',
      'pageBreak',
    ]),
    text: z
      .string()
      .optional()
      .describe(
        'heading/paragraph/code/quote text. Inline **bold**, *italic*, `code` and [links](https://…) are supported.',
      ),
    level: z
      .number()
      .int()
      .min(1)
      .max(6)
      .optional()
      .describe('Heading level 1-6 (default 1).'),
    items: z
      .array(z.string())
      .optional()
      .describe('bullets/numbered list items.'),
    header: z.array(z.string()).optional().describe('table header cells.'),
    rows: z.array(z.array(z.string())).optional().describe('table body rows.'),
  })
  .strict()

type BlockInput = z.infer<typeof blockInput>

function toDocBlocks(blocks: BlockInput[]): DocBlock[] | string {
  const result: DocBlock[] = []
  for (const [index, block] of blocks.entries()) {
    const where = `blocks[${index}] (${block.type})`
    switch (block.type) {
      case 'heading':
      case 'paragraph':
      case 'code':
      case 'quote':
        if (block.text === undefined) return `${where}: text is required.`
        result.push(
          block.type === 'heading'
            ? { type: 'heading', level: block.level ?? 1, text: block.text }
            : { type: block.type, text: block.text },
        )
        break
      case 'bullets':
      case 'numbered':
        if (!block.items?.length) return `${where}: items is required.`
        result.push({
          type: block.type,
          items: block.items.map((text) => ({ text, level: 0 })),
        })
        break
      case 'table':
        if (!block.rows?.length && !block.header?.length) {
          return `${where}: header or rows is required.`
        }
        result.push({
          type: 'table',
          header: block.header,
          rows: block.rows ?? [],
        })
        break
      case 'pageBreak':
        result.push({ type: 'pageBreak' })
        break
    }
  }
  return result
}

/** Whether a block was written as Markdown, where "\*" means "*". */
type TextSource = 'markdown' | 'plain'

function runsFor(
  text: string,
  source: TextSource,
  base: { bold?: boolean; italics?: boolean; font?: string } = {},
): Array<TextRun | ExternalHyperlink> {
  const result: Array<TextRun | ExternalHyperlink> = []
  const paragraphRtl = isRightToLeftText(text)
  for (const run of parseInline(text, {
    escapes: source === 'markdown',
  }) as InlineRun[]) {
    const rightToLeft =
      isRightToLeftText(run.text) ||
      (paragraphRtl && textDirection(run.text) === undefined)
    const textRuns = run.text.split('\n').map(
      (line, index) =>
        new TextRun({
          text: line,
          ...(index > 0 ? { break: 1 } : {}),
          ...(rightToLeft ? { rightToLeft: true } : {}),
          bold: base.bold || run.bold,
          italics: base.italics || run.italic,
          ...(run.code || base.font ? { font: base.font ?? MONO_FONT } : {}),
          ...(run.link ? { style: 'Hyperlink' } : {}),
        }),
    )
    if (run.link) {
      result.push(new ExternalHyperlink({ link: run.link, children: textRuns }))
    } else {
      result.push(...textRuns)
    }
  }
  return result
}

function tableFor(
  block: Extract<DocBlock, { type: 'table' }>,
  source: TextSource,
): Table {
  const width = Math.max(
    block.header?.length ?? 0,
    ...block.rows.map((row) => row.length),
    1,
  )
  const pad = (row: string[]) => [
    ...row,
    ...Array.from({ length: width - row.length }, () => ''),
  ]
  const tableRtl = isRightToLeftText(
    [...(block.header ?? []), ...block.rows.flat()].join(' '),
  )
  const cell = (text: string, header: boolean) => {
    const rtl = tableRtl || isRightToLeftText(text)
    return new TableCell({
      children: [
        new Paragraph({
          ...(rtl ? { bidirectional: true } : {}),
          children: runsFor(text, source, { bold: header }),
        }),
      ],
      ...(header && {
        shading: { type: ShadingType.CLEAR, color: 'auto', fill: 'F3F4F6' },
      }),
    })
  }
  const rows = [
    ...(block.header?.length
      ? [
          new TableRow({
            tableHeader: true,
            children: pad(block.header).map((text) => cell(text, true)),
          }),
        ]
      : []),
    ...block.rows.map(
      (row) =>
        new TableRow({ children: pad(row).map((text) => cell(text, false)) }),
    ),
  ]
  return new Table({
    rows,
    width: { size: 100, type: WidthType.PERCENTAGE },
    ...(tableRtl ? { visuallyRightToLeft: true } : {}),
  })
}

/** The last item at one nesting level of an open list. */
interface OpenLevel {
  numbered: boolean
  /** Numbering used at this level; bullets in between do not end it. */
  numbering?: string
}

/**
 * Gives list items their Word numbering. A list, or numbers under a bullet,
 * get a numbering of their own and so start at 1; Word itself starts numbers
 * over below a number of the same numbering.
 */
class ListNumbering {
  readonly references: string[] = []
  readonly starts = new Map<string, number>()
  private readonly open: Record<ListBlock['type'], OpenLevel[]> = {
    bullets: [],
    numbered: [],
  }

  /** The numbering of each item of a list, undefined for bullets. */
  forList(list: ListBlock): Array<string | undefined> {
    if (!list.continues) this.open[list.type] = []
    const open = this.open[list.type]
    return list.items.map(({ level, marker }) => {
      const numbered = marker ? marker === 'number' : list.type === 'numbered'
      open.length = Math.min(open.length, level + 1)
      const parent = open[level - 1]
      const numbering =
        open[level]?.numbering ??
        (numbered
          ? ((parent?.numbered ? parent.numbering : undefined) ??
            this.start(level === 0 ? list.start : undefined))
          : undefined)
      open[level] = { numbered, numbering }
      return numbered ? numbering : undefined
    })
  }

  private start(start?: number): string {
    const reference = `${NUMBERING_REFERENCE}-${this.references.length + 1}`
    this.references.push(reference)
    if (start !== undefined) this.starts.set(reference, start)
    return reference
  }
}

/** Renders blocks into docx body children. */
function renderDocxChildren(
  blocks: DocBlock[],
  numbering: ListNumbering,
  source: TextSource,
): Array<Paragraph | Table> {
  const children: Array<Paragraph | Table> = []
  for (const block of blocks) {
    switch (block.type) {
      case 'heading': {
        const rtl = isRightToLeftText(block.text)
        children.push(
          new Paragraph({
            heading: HEADINGS[Math.min(Math.max(block.level, 1), 6) - 1],
            ...(rtl ? { bidirectional: true } : {}),
            children: runsFor(block.text, source),
          }),
        )
        break
      }
      case 'paragraph': {
        const rtl = isRightToLeftText(block.text)
        children.push(
          new Paragraph({
            ...(rtl ? { bidirectional: true } : {}),
            children: runsFor(block.text, source),
          }),
        )
        break
      }
      case 'quote': {
        const rtl = isRightToLeftText(block.text)
        children.push(
          new Paragraph({
            indent: { left: 720 },
            ...(rtl ? { bidirectional: true } : {}),
            children: runsFor(block.text, source, { italics: true }),
          }),
        )
        break
      }
      case 'code':
        for (const line of block.text.split('\n')) {
          children.push(
            new Paragraph({
              shading: {
                type: ShadingType.CLEAR,
                color: 'auto',
                fill: 'F3F4F6',
              },
              spacing: { after: 0 },
              children: [
                new TextRun({ text: line, font: MONO_FONT, size: 18 }),
              ],
            }),
          )
        }
        break
      case 'bullets':
      case 'numbered': {
        const references = numbering.forList(block)
        for (const [index, { level, text }] of block.items.entries()) {
          const reference = references[index]
          const rtl = isRightToLeftText(text)
          children.push(
            new Paragraph({
              ...(reference
                ? { numbering: { reference, level } }
                : { bullet: { level } }),
              ...(rtl ? { bidirectional: true } : {}),
              children: runsFor(text, source),
            }),
          )
        }
        break
      }
      case 'table':
        children.push(tableFor(block, source))
        // Word merges adjacent tables; an empty paragraph keeps them apart.
        children.push(new Paragraph({}))
        break
      case 'pageBreak':
        children.push(new Paragraph({ children: [new PageBreak()] }))
        break
    }
  }
  return children
}

const NUMBER_FORMATS = [
  LevelFormat.DECIMAL,
  LevelFormat.LOWER_LETTER,
  LevelFormat.LOWER_ROMAN,
  LevelFormat.DECIMAL,
  LevelFormat.LOWER_LETTER,
]

/** Builds the .docx bytes for a title, blocks and the blocks read from Markdown. */
export async function buildDocx(
  title: string | undefined,
  blocks: DocBlock[],
  markdownBlocks: DocBlock[] = [],
): Promise<Uint8Array> {
  const numbering = new ListNumbering()
  const children = [
    ...renderDocxChildren(blocks, numbering, 'plain'),
    ...renderDocxChildren(markdownBlocks, numbering, 'markdown'),
  ]
  const doc = new Document({
    creator: 'Roo',
    title: title ?? 'Document',
    numbering: {
      config: numbering.references.map((reference) => ({
        reference,
        levels: NUMBER_FORMATS.map((format, level) => ({
          level,
          format,
          text: `%${level + 1}.`,
          alignment: AlignmentType.START,
          ...(level === 0 && numbering.starts.has(reference)
            ? { start: numbering.starts.get(reference) }
            : {}),
          style: {
            paragraph: { indent: { left: 720 * (level + 1), hanging: 360 } },
          },
        })),
      })),
    },
    sections: [
      {
        children: [
          ...(title
            ? [
                new Paragraph({
                  heading: HeadingLevel.TITLE,
                  ...(isRightToLeftText(title) ? { bidirectional: true } : {}),
                  children: runsFor(title, 'plain'),
                }),
              ]
            : []),
          ...children,
        ],
      },
    ],
  })
  return new Uint8Array(await Packer.toBuffer(doc))
}

/** Pictures in Markdown are not embedded; count them to say so in the result. */
function countMarkdownPictures(markdown: string): number {
  let count = 0
  let fence: string | undefined
  for (const line of markdown.split(/\r\n?|\n/)) {
    const trimmed = line.trim()
    const marker = /^(`{3,}|~{3,})/.exec(trimmed)?.[1]
    if (marker) {
      if (!fence) {
        fence = marker[0]
        continue
      }
      if (
        trimmed.length >= marker.length &&
        [...trimmed].every((character) => character === fence)
      ) {
        fence = undefined
        continue
      }
    }
    if (fence) continue
    const text = line.replace(/`[^`]*`/g, '')
    count +=
      text.match(/!\[[^\]]*\]\((?:[^()\s]|\([^()\s]*\))+(?:\s+"[^"]*")?\)/g)
        ?.length ?? 0
  }
  return count
}

export const document_docx = defineTool({
  name: 'document_docx',
  description:
    'Create a Word (.docx) document and save it as a file, returning its path. Provide `markdown` (headings, paragraphs, nested -/1. lists, pipe tables, ``` code, > quotes, **bold**/*italic*/`code`/[links](url)) and/or structured `blocks` (heading, paragraph, bullets, numbered, table, code, quote, pageBreak). Blocks come first when both are given. For a PDF use document_pdf; for slides use document_pptx.',
  input: z
    .object({
      title: z
        .string()
        .optional()
        .describe(
          'Document title, shown at the top and used as the default file name.',
        ),
      markdown: z.string().optional().describe('Document body as Markdown.'),
      blocks: z.array(blockInput).max(2000).optional(),
      filename: z
        .string()
        .min(1)
        .max(120)
        .optional()
        .describe(
          'File name without the extension. Defaults to the title or "document".',
        ),
    })
    .strict(),
  annotations: { title: 'Create a Word document', readOnlyHint: true },
  handler: async (args) => {
    if (!args.markdown?.trim() && !args.blocks?.length) {
      return errorResult('document_docx: provide markdown or blocks.')
    }
    const structured = toDocBlocks(args.blocks ?? [])
    if (typeof structured === 'string') {
      return errorResult(`document_docx: ${structured}`)
    }
    const written = args.markdown ? parseMarkdownBlocks(args.markdown) : []
    const blockCount = structured.length + written.length
    const pictures =
      countMarkdownPictures(args.markdown ?? '') +
      (args.blocks ?? [])
        .filter((block) => block.type !== 'code')
        .flatMap(({ text, items, header, rows }) => [
          text ?? '',
          ...(items ?? []),
          ...(header ?? []),
          ...(rows ?? []).flat(),
        ])
        .reduce((sum, text) => sum + countMarkdownPictures(text), 0)
    const bytes = await buildDocx(
      args.title?.trim() || undefined,
      structured,
      written,
    )
    const path = await writeNamedToolOutputFile({
      filename: args.filename ?? (args.title?.trim() || 'document'),
      extension: 'docx',
      content: bytes,
    })
    const picturesNote = pictures
      ? `\n${pictures} picture(s) in the text were not added; this tool makes text-only Word documents.`
      : ''
    return textResult(
      `Saved the Word document (${blockCount} blocks, ${bytes.length} bytes) to: ${path}${picturesNote}`,
      {
        filename: path.split(/[\\/]/).pop() ?? path,
        path,
        bytes: bytes.length,
        blocks: blockCount,
        ...(pictures > 0 && { picturesOmitted: pictures }),
      },
    )
  },
})
