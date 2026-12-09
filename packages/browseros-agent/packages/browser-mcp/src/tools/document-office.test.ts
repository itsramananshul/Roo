import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSession } from '@browseros/browser-core/core/session'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { document_docx } from './document-docx'
import { document_csv, document_xlsx } from './document-xlsx'
import { executeTool, type ToolResult } from './framework'
import { parseInline, parseMarkdownBlocks } from './markdown-blocks'

/** exceljs types its input as its own Buffer interface; any byte array works at runtime. */
function asExcelBuffer(bytes: Uint8Array): ExcelJS.Buffer {
  return bytes as unknown as ExcelJS.Buffer
}

const session = {} as BrowserSession
let dir: string
const previous = process.env.BROWSEROS_DIR

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'document-office-'))
  process.env.BROWSEROS_DIR = dir
})
afterAll(() => {
  if (previous === undefined) delete process.env.BROWSEROS_DIR
  else process.env.BROWSEROS_DIR = previous
  rmSync(dir, { recursive: true, force: true })
})

function pathOf(result: ToolResult): string {
  expect(result.isError).toBeFalsy()
  return (result.structuredContent as { path: string }).path
}

async function documentXml(path: string): Promise<string> {
  const zip = await JSZip.loadAsync(readFileSync(path))
  return (await zip.file('word/document.xml')?.async('string')) ?? ''
}

/** Visible text of each paragraph, in order, from WordprocessingML. */
function paragraphs(xml: string): string[] {
  return [...xml.matchAll(/<w:p[ >][\s\S]*?<\/w:p>/g)]
    .map((match) =>
      [...match[0].matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>/g)]
        .map((text) => text[1])
        .join(''),
    )
    .filter(Boolean)
}

describe('markdown blocks', () => {
  it('parses headings, nested lists, tables, code and quotes', () => {
    const blocks = parseMarkdownBlocks(
      [
        '# Title',
        'First line',
        'continues here.',
        '',
        '- one',
        '  - nested',
        '- two',
        '',
        '1. first',
        '2. second',
        '',
        '| A | B |',
        '|---|---|',
        '| 1 | 2 |',
        '',
        '```',
        'code line',
        '```',
        '> quoted',
      ].join('\n'),
    )
    expect(blocks).toEqual([
      { type: 'heading', level: 1, text: 'Title' },
      { type: 'paragraph', text: 'First line continues here.' },
      {
        type: 'bullets',
        items: [
          { text: 'one', level: 0 },
          { text: 'nested', level: 1 },
          { text: 'two', level: 0 },
        ],
      },
      {
        type: 'numbered',
        items: [
          { text: 'first', level: 0 },
          { text: 'second', level: 0 },
        ],
      },
      { type: 'table', header: ['A', 'B'], rows: [['1', '2']] },
      { type: 'code', text: 'code line' },
      { type: 'quote', text: 'quoted' },
    ])
  })

  it('splits inline bold, italic, code and links', () => {
    expect(parseInline('a **b** *c* `d` [e](https://x.test)')).toEqual([
      { text: 'a ' },
      { text: 'b', bold: true },
      { text: ' ' },
      { text: 'c', italic: true },
      { text: ' ' },
      { text: 'd', code: true },
      { text: ' ' },
      { text: 'e', link: 'https://x.test' },
    ])
  })
})

describe('document_docx', () => {
  it('writes blocks and converted Markdown into a valid .docx', async () => {
    const result = await executeTool(
      document_docx,
      {
        title: 'Trip Report',
        blocks: [
          { type: 'heading', text: 'Summary', level: 1 },
          { type: 'paragraph', text: 'We **went** north.' },
          { type: 'bullets', items: ['Tent', 'Stove'] },
          {
            type: 'table',
            header: ['Day', 'Miles'],
            rows: [
              ['Mon', '12'],
              ['Tue', '9'],
            ],
          },
        ],
        markdown: '## Next steps\n\n1. Book permits\n2. Buy maps',
      },
      { session },
    )
    const path = pathOf(result)
    expect(path.endsWith('Trip-Report.docx')).toBe(true)
    const xml = await documentXml(path)
    const text = paragraphs(xml)
    expect(text).toEqual([
      'Trip Report',
      'Summary',
      'We went north.',
      'Tent',
      'Stove',
      'Day',
      'Miles',
      'Mon',
      '12',
      'Tue',
      '9',
      'Next steps',
      'Book permits',
      'Buy maps',
    ])
    expect(xml).toContain('w:val="Title"')
    expect(xml).toContain('w:val="Heading2"')
    expect(xml).toContain('<w:tbl>')
    expect(xml).toContain('<w:b/>')
    expect(xml).toContain('<w:numPr>')
  })

  it('rejects an empty document and incomplete blocks', async () => {
    const empty = await executeTool(document_docx, { title: 'x' }, { session })
    expect(empty.isError).toBe(true)
    const missing = await executeTool(
      document_docx,
      { blocks: [{ type: 'bullets' }] },
      { session },
    )
    expect(missing.isError).toBe(true)
  })
})

describe('document_xlsx and document_csv', () => {
  it('writes sheets with bold frozen headers, widths and formulas', async () => {
    const result = await executeTool(
      document_xlsx,
      {
        filename: 'budget',
        sheets: [
          {
            name: 'Costs',
            header: ['Item', 'Amount'],
            rows: [
              ['Rent', 1200],
              ['Food', 400.5],
              ['Total', '=SUM(B2:B3)'],
            ],
            widths: [20],
          },
          { name: 'Notes', rows: [['plain', true, null]] },
        ],
      },
      { session },
    )
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(asExcelBuffer(readFileSync(pathOf(result))))
    const costs = workbook.getWorksheet('Costs')
    expect(costs?.getRow(1).font?.bold).toBe(true)
    expect(costs?.views[0]).toMatchObject({ state: 'frozen', ySplit: 1 })
    expect(costs?.getColumn(1).width).toBe(20)
    expect(costs?.getColumn(2).width).toBeGreaterThanOrEqual(6)
    expect(costs?.getCell('B2').value).toBe(1200)
    expect(costs?.getCell('B4').value).toMatchObject({ formula: 'SUM(B2:B3)' })
    const notes = workbook.getWorksheet('Notes')
    expect(notes?.getCell('A1').value).toBe('plain')
    expect(notes?.getCell('B1').value).toBe(true)
    expect(notes?.views ?? []).toHaveLength(0)
  })

  it('writes RFC 4180 CSV', async () => {
    const result = await executeTool(
      document_csv,
      { header: ['a', 'b'], rows: [['x,y', 2]], filename: 'out' },
      { session },
    )
    expect(readFileSync(pathOf(result), 'utf8')).toBe('a,b\r\n"x,y",2\r\n')
  })
})
