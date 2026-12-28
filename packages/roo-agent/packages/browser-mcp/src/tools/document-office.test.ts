import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { document_docx } from './document-docx'
import { document_pptx } from './document-pptx'
import { document_csv, document_xlsx } from './document-xlsx'
import { executeTool, type ToolResult } from './framework'
import {
  type DocBlock,
  parseInline,
  parseMarkdownBlocks,
} from './markdown-blocks'

/** exceljs types its input as its own Buffer interface; any byte array works at runtime. */
function asExcelBuffer(bytes: Uint8Array): ExcelJS.Buffer {
  return bytes as unknown as ExcelJS.Buffer
}

const session = {} as BrowserSession
let dir: string
const previous = process.env.ROO_DIR

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'document-office-'))
  process.env.ROO_DIR = dir
})
afterAll(() => {
  if (previous === undefined) delete process.env.ROO_DIR
  else process.env.ROO_DIR = previous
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

  it('reads headings underlined with = or -', () => {
    expect(parseMarkdownBlocks('Title\n=====')).toEqual([
      { type: 'heading', level: 1, text: 'Title' },
    ])
    expect(parseMarkdownBlocks('Title\n---\ntext')).toEqual([
      { type: 'heading', level: 2, text: 'Title' },
      { type: 'paragraph', text: 'text' },
    ])
  })

  it('ends a code block only at a fence as long as its opening one', () => {
    expect(
      parseMarkdownBlocks('````md\n```js\nx\n```\nafter\n````\nend'),
    ).toEqual([
      { type: 'code', text: '```js\nx\n```\nafter' },
      { type: 'paragraph', text: 'end' },
    ])
    expect(parseMarkdownBlocks('~~~\ncode\n~~~~\nafter')).toEqual([
      { type: 'code', text: 'code' },
      { type: 'paragraph', text: 'after' },
    ])
    expect(parseMarkdownBlocks('```\n```js\nx\n```\nafter')).toEqual([
      { type: 'code', text: '```js\nx' },
      { type: 'paragraph', text: 'after' },
    ])
  })

  it('keeps Markdown hard line breaks in a paragraph', () => {
    expect(parseMarkdownBlocks('Line one  \nLine two\\\nLine three')).toEqual([
      { type: 'paragraph', text: 'Line one\nLine two\nLine three' },
    ])
    expect(parseMarkdownBlocks('Line one\nLine two')).toEqual([
      { type: 'paragraph', text: 'Line one Line two' },
    ])
  })

  it('keeps quoted paragraphs and list items on their own lines', () => {
    expect(parseMarkdownBlocks('> one\n>\n> two\n> - a\n> - b')).toEqual([
      { type: 'quote', text: 'one\ntwo\n- a\n- b' },
    ])
    expect(parseMarkdownBlocks('> one\n> two')).toEqual([
      { type: 'quote', text: 'one two' },
    ])
  })

  it('keeps a one-line fenced code span as a paragraph and code run', async () => {
    const markdown = '```npm install```\n\nNext paragraph\n\n# Heading'
    expect(parseMarkdownBlocks(markdown)).toEqual([
      { type: 'paragraph', text: '```npm install```' },
      { type: 'paragraph', text: 'Next paragraph' },
      { type: 'heading', level: 1, text: 'Heading' },
    ])
    expect(parseInline('```npm install```')).toEqual([
      { text: 'npm install', code: true },
    ])
    const result = await executeTool(document_docx, { markdown }, { session })
    expect(paragraphs(await documentXml(pathOf(result)))).toEqual([
      'npm install',
      'Next paragraph',
      'Heading',
    ])
  })

  it('keeps a list start number and does not let a year break a paragraph', () => {
    expect(parseMarkdownBlocks('5. five\n6. six')).toEqual([
      {
        type: 'numbered',
        start: 5,
        items: [
          { text: 'five', level: 0 },
          { text: 'six', level: 0 },
        ],
      },
    ])
    expect(
      parseMarkdownBlocks('The best year was\n2019. We sold a lot'),
    ).toEqual([
      { type: 'paragraph', text: 'The best year was 2019. We sold a lot' },
    ])
  })

  it('keeps a heading ending in a hash sign but drops spaced closing hashes', () => {
    expect(parseMarkdownBlocks('## Learn C#')).toEqual([
      { type: 'heading', level: 2, text: 'Learn C#' },
    ])
    expect(parseMarkdownBlocks('# Title ###')).toEqual([
      { type: 'heading', level: 1, text: 'Title' },
    ])
  })

  it('reads a table whose divider has one dash per column', () => {
    expect(parseMarkdownBlocks('| A | B |\n|-|-|\n| 1 | 2 |')).toEqual([
      {
        type: 'table',
        header: ['A', 'B'],
        rows: [['1', '2']],
      },
    ])
  })

  it('keeps bullets nested in a numbered list, and the numbering going', () => {
    expect(
      parseMarkdownBlocks('1. one\n    - detail\n\n2. two\n   goes on'),
    ).toEqual([
      {
        type: 'numbered',
        items: [
          { text: 'one', level: 0 },
          { text: 'detail', level: 1, marker: 'bullet' },
          { text: 'two goes on', level: 0 },
        ],
      },
    ])
  })

  it('keeps blocks under a list item whole, and the list going', () => {
    const list = (text: string) => [{ text, level: 0 }]
    const between: Array<[string, DocBlock]> = [
      ['```bash\n   npm i\n   ```', { type: 'code', text: '   npm i' }],
      [
        '| A | B |\n   | --- | --- |\n   | 1 | 2 |',
        { type: 'table', header: ['A', 'B'], rows: [['1', '2']] },
      ],
      ['> quoted', { type: 'quote', text: 'quoted' }],
      ['## Part', { type: 'heading', level: 2, text: 'Part' }],
    ]
    for (const [text, block] of between) {
      for (const gap of ['\n', '\n\n']) {
        expect(
          parseMarkdownBlocks(`1. one${gap}   ${text}${gap}2. two`),
        ).toEqual([
          { type: 'numbered', items: list('one') },
          block,
          { type: 'numbered', items: list('two'), continues: true },
        ])
      }
    }
    expect(parseMarkdownBlocks('1. one\n\n   more\n\n1. two')).toEqual([
      { type: 'numbered', items: list('one') },
      { type: 'paragraph', text: 'more' },
      { type: 'numbered', items: list('two'), continues: true },
    ])
  })

  it('starts a new list at a new 1, and keeps rules out of lists', () => {
    expect(
      parseMarkdownBlocks('1. a\n2. b\n\n1. c\n\n- d\n\n* * *\n\n- e'),
    ).toEqual([
      {
        type: 'numbered',
        items: [
          { text: 'a', level: 0 },
          { text: 'b', level: 0 },
        ],
      },
      { type: 'numbered', items: [{ text: 'c', level: 0 }] },
      { type: 'bullets', items: [{ text: 'd', level: 0 }] },
      { type: 'bullets', items: [{ text: 'e', level: 0 }] },
    ])
  })

  it('ends a list at a new paragraph or another kind of list', () => {
    const types = parseMarkdownBlocks('- a\n\ntext\n\n- b\n\n1. c').map(
      (block) => block.type,
    )
    expect(types).toEqual(['bullets', 'paragraph', 'bullets', 'numbered'])
  })

  it.each([
    'Set MAX_FILE_SIZE and user_id in config_file_name',
    'mail a_b@x.com or c_d@x.com',
    'https://example.com/my_long_page_name.html',
    'https://example.com/_next_/a*b*c?x=_y_',
    'edit __init__.py and src/__tests__/a_test.ts',
    '5*3 and 4*2',
    '2*(3+4) and (a+b)*2, width*height and a*b',
    '2**3 and 2**4',
    'Name: ________ Date: ____',
  ])('keeps the underscores and asterisks of %s', (text) => {
    expect(parseInline(text)).toEqual([{ text }])
  })

  it('still reads emphasis next to names, sums and links', () => {
    expect(parseInline('foo_bar at [x](https://a.com/b_c)')).toEqual([
      { text: 'foo_bar at ' },
      { text: 'x', link: 'https://a.com/b_c' },
    ])
    expect(parseInline('_set user_id_, __all of it__: *5*3 is 15*')).toEqual([
      { text: 'set user_id', italic: true },
      { text: ', ' },
      { text: 'all of it', bold: true },
      { text: ': ' },
      { text: '5*3 is 15', italic: true },
    ])
    expect(parseInline('**Key**word, 共**5**个*重点*内容')).toEqual([
      { text: 'Key', bold: true },
      { text: 'word, 共' },
      { text: '5', bold: true },
      { text: '个' },
      { text: '重点', italic: true },
      { text: '内容' },
    ])
    expect(parseInline('***a*** *b **c** d*')).toEqual([
      { text: 'a', bold: true, italic: true },
      { text: ' ' },
      { text: 'b ', italic: true },
      { text: 'c', bold: true, italic: true },
      { text: ' d', italic: true },
    ])
  })

  it('shows backslash-escaped signs as plain text', () => {
    expect(parseInline('Price \\*excl. VAT\\* 5')).toEqual([
      { text: 'Price *excl. VAT* 5' },
    ])
    expect(parseInline('\\[not a link\\](x) and \\\\')).toEqual([
      { text: '[not a link](x) and \\' },
    ])
  })

  it('keeps Windows paths whole next to escaped signs', () => {
    const S = String.raw
    for (const text of [
      S`C:\Users\anna\.config\_old`,
      'Share: \\\\server\\public\\_new and D:\\Exports\\',
      S`C:\Program Files (x86)\_old, (C:\Users\Anna Smith\.ssh)`,
      S`%APPDATA%\.roo`,
      S`C:\logs\*.txt and C:\tmp\*.txt, D:\a\*.* or D:\b\*`,
    ]) {
      expect(parseInline(text)).toEqual([{ text }])
    }
    expect(parseInline(S`**C:\Temp\** is not \*bold\*`)).toEqual([
      { text: 'C:\\Temp\\', bold: true },
      { text: ' is not *bold*' },
    ])
    expect(parseInline(S`In C:\Temp and in my\_file`)).toEqual([
      { text: S`In C:\Temp and in my_file` },
    ])
    expect(parseInline(S`C:\\Users\\\_old, \\\\server\\x`)).toEqual([
      { text: S`C:\Users\_old, \\server\x` },
    ])
  })

  it('takes a backslash at the end of a path or paragraph as text', () => {
    const S = String.raw
    expect(
      parseMarkdownBlocks(
        `Files are in D:\\Exports\\\n\nBackup in\nD:\\Old\\\nsince May\n\nlast\\`,
      ),
    ).toEqual([
      { type: 'paragraph', text: 'Files are in D:\\Exports\\' },
      { type: 'paragraph', text: S`Backup in D:\Old\ since May` },
      { type: 'paragraph', text: 'last\\' },
    ])
  })

  it('reads bold, italic and code inside a link label', () => {
    expect(parseInline('[**Title**](https://a.com)')).toEqual([
      { text: 'Title', bold: true, link: 'https://a.com' },
    ])
    expect(parseInline('[*note* and `code`](https://a.com)')).toEqual([
      { text: 'note', italic: true, link: 'https://a.com' },
      { text: ' and ', link: 'https://a.com' },
      { text: 'code', code: true, link: 'https://a.com' },
    ])
  })

  it('keeps balanced brackets inside a link address', () => {
    expect(
      parseInline('[wiki](https://en.wikipedia.org/wiki/Mercury_(planet))'),
    ).toEqual([
      {
        text: 'wiki',
        link: 'https://en.wikipedia.org/wiki/Mercury_(planet)',
      },
    ])
  })

  it('drops the picture marker and says pictures are not added', async () => {
    expect(parseInline('![Chart](https://a.com/c.png)')).toEqual([
      { text: 'Chart', link: 'https://a.com/c.png' },
    ])
    const result = await executeTool(
      document_docx,
      { markdown: 'See ![Chart](https://a.com/c.png) here' },
      { session },
    )
    expect(paragraphs(await documentXml(pathOf(result)))).toEqual([
      'See Chart here',
    ])
    const text = result.content
      .map((part) => (part.type === 'text' ? part.text : ''))
      .join('\n')
    expect(text).toContain('1 picture(s)')
    expect(text).toContain('not added')
  })

  it('reads pictures in links, local pictures and links without a label', async () => {
    expect(
      parseInline('[![Build](https://a.com/b.svg)](https://a.com)'),
    ).toEqual([{ text: 'Build', link: 'https://a.com' }])
    // Nobody who gets the document can open these.
    expect(parseInline('![Chart](./out/chart.png)')).toEqual([
      { text: 'Chart' },
    ])
    expect(parseInline('![Chart](data:image/png;base64,AAAA)')).toEqual([
      { text: 'Chart' },
    ])
    expect(parseInline('a ![](https://a.com/c.png) b')).toEqual([
      { text: 'a  b' },
    ])
    expect(parseInline('[](https://a.com)')).toEqual([
      { text: '[](https://a.com)' },
    ])
    const result = await executeTool(
      document_docx,
      {
        blocks: [
          { type: 'paragraph', text: 'See ![Chart](https://a.com/c.png)' },
          { type: 'code', text: '![Chart](https://a.com/c.png)' },
        ],
      },
      { session },
    )
    expect(result.structuredContent).toMatchObject({ picturesOmitted: 1 })
  })

  it('reads pictures by reference and with spaces in their address', async () => {
    expect(parseInline('a ![x](my chart.png) b')).toEqual([{ text: 'a x b' }])
    expect(parseInline('![x](<my chart.png> "Title")')).toEqual([{ text: 'x' }])
    expect(parseInline('![x](https://a.com/my chart.png "T")')).toEqual([
      { text: 'x', link: 'https://a.com/my%20chart.png' },
    ])
    expect(parseInline('![Ref][nowhere]')).toEqual([{ text: 'Ref' }])
    const result = await executeTool(
      document_docx,
      {
        markdown: `![Ref][chart] and [site][Home], \`![code][chart]\`

![x](my chart.png)

[![Build][chart]][home]

\`\`\`
![kept][chart]
[chart]: kept
\`\`\`

A list[0][1] stays.

[chart]: https://a.com/ref.png "Title"
[home]: <https://a.com>
[unused]: https://a.com/unused`,
      },
      { session },
    )
    const zip = await JSZip.loadAsync(readFileSync(pathOf(result)))
    expect(paragraphs(await documentXml(pathOf(result)))).toEqual([
      'Ref and site, ![code][chart]',
      'x',
      'Build',
      '![kept][chart]',
      '[chart]: kept',
      'A list[0][1] stays.',
      '[unused]: https://a.com/unused',
    ])
    const links =
      (await zip.file('word/_rels/document.xml.rels')?.async('string')) ?? ''
    expect(links).toContain('"https://a.com/ref.png"')
    expect(links).toContain('"https://a.com"')
    expect(result.structuredContent).toMatchObject({ picturesOmitted: 3 })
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

  /** The number Word gives each numbered paragraph, by the numbering it uses. */
  async function numbersIn(markdown: string): Promise<string[]> {
    const result = await executeTool(document_docx, { markdown }, { session })
    const xml = await documentXml(pathOf(result))
    const counts = new Map<string, number[]>()
    return [...xml.matchAll(/<w:p[ >][\s\S]*?<\/w:p>/g)].flatMap(([p]) => {
      const text = paragraphs(p)[0]
      const level = Number(/<w:ilvl w:val="(\d+)"/.exec(p)?.[1])
      const id = /<w:numId w:val="(\d+)"/.exec(p)?.[1]
      // Numbering 1 is the bullets.
      if (!id || id === '1') return []
      const count = counts.get(id) ?? []
      counts.set(id, count)
      count.length = Math.min(count.length, level + 1)
      count[level] = (count[level] ?? 0) + 1
      return [`${count[level]} ${text}`]
    })
  }

  it('starts numbers over under each bullet', async () => {
    expect(
      await numbersIn(
        '- Monday\n  1. wake\n  2. eat\n- Tuesday\n  1. work\n\n     long\n\n  2. rest',
      ),
    ).toEqual(['1 wake', '2 eat', '1 work', '2 rest'])
    expect(
      await numbersIn('1. a\n   1. b\n   2. c\n2. d\n   1. e\n3. f'),
    ).toEqual(['1 a', '1 b', '2 c', '2 d', '1 e', '3 f'])
  })

  it('goes on counting after a paragraph between two numbers', async () => {
    expect(
      await numbersIn(
        '1. one\n\ntext\n\n2. two\n```\ncode\n```\n3. three\n\n## New\n\n1. first',
      ),
    ).toEqual(['1 one', '2 two', '3 three', '1 first'])
  })

  it('writes the written starting number into the Word numbering', async () => {
    const result = await executeTool(
      document_docx,
      { markdown: '5. five\n6. six\n\n2026. The year was good' },
      { session },
    )
    const path = pathOf(result)
    const zip = await JSZip.loadAsync(readFileSync(path))
    const numbering =
      (await zip.file('word/numbering.xml')?.async('string')) ?? ''
    expect(numbering).toContain('<w:start w:val="5"/>')
    expect(numbering).toContain('<w:start w:val="2026"/>')
    expect(paragraphs(await documentXml(path))).toEqual([
      'five',
      'six',
      'The year was good',
    ])
    const year = await executeTool(
      document_docx,
      { markdown: 'The best year was\n2019. We sold a lot' },
      { session },
    )
    expect(paragraphs(await documentXml(pathOf(year)))).toEqual([
      'The best year was 2019. We sold a lot',
    ])
  })

  it('keeps line breaks inside paragraphs, quotes, bullets and cells', async () => {
    const result = await executeTool(
      document_docx,
      {
        blocks: [
          { type: 'paragraph', text: '12 High Street\nLondon\nUK' },
          { type: 'quote', text: 'Roses\nViolets' },
          { type: 'bullets', items: ['a\nb'] },
          { type: 'table', header: ['h'], rows: [['x\ny']] },
        ],
      },
      { session },
    )
    const xml = await documentXml(pathOf(result))
    expect((xml.match(/<w:br/g) ?? []).length).toBeGreaterThanOrEqual(5)
    for (const piece of [
      '12 High Street',
      'London',
      'UK',
      'Roses',
      'Violets',
      'a',
      'b',
      'x',
      'y',
    ]) {
      expect(xml).toContain(`>${piece}<`)
    }
    expect(xml).not.toContain('>12 High Street\nLondon\nUK<')
  })

  it('unescapes signs in Markdown but never in blocks', async () => {
    const S = String.raw
    const text = S`^\d+\.\d{2}$ in C:\Users\_old, 3 \* 4`
    const result = await executeTool(
      document_docx,
      {
        title: S`About a\.b`,
        blocks: [
          { type: 'paragraph', text },
          { type: 'heading', text },
          { type: 'quote', text },
          { type: 'bullets', items: [text] },
          { type: 'table', rows: [[text]] },
        ],
        markdown: S`3 \* 4 in C:\Users\_old`,
      },
      { session },
    )
    expect(paragraphs(await documentXml(pathOf(result)))).toEqual([
      S`About a\.b`,
      text,
      text,
      text,
      text,
      text,
      S`3 * 4 in C:\Users\_old`,
    ])
  })

  it('turns <br> in a Markdown table cell into a line break', async () => {
    const result = await executeTool(
      document_docx,
      { markdown: '| A | B |\n|---|---|\n| x<br>y | 2 |' },
      { session },
    )
    const xml = await documentXml(pathOf(result))
    expect(xml).not.toContain('&lt;br&gt;')
    expect(xml).toContain('>x<')
    expect(xml).toContain('>y<')
    expect(xml).toContain('<w:br')
  })

  it('lays out Arabic text right to left in Word', async () => {
    const result = await executeTool(
      document_docx,
      {
        title: 'تقرير الربع الثالث',
        markdown: [
          '# مقدمة',
          '',
          'بلغت المبيعات 1500 وحدة في Q3 (زيادة 10%).',
          '',
          '- أول بند.',
          '- ثاني بند!',
          '',
          '| الاسم | العدد |',
          '|---|---|',
          '| أحمد | 5 |',
        ].join('\n'),
      },
      { session },
    )
    const xml = await documentXml(pathOf(result))
    expect(xml).toContain('<w:bidi/>')
    expect(xml).toContain('<w:rtl/>')
    expect(xml).toContain('<w:bidiVisual/>')
    const english = await executeTool(
      document_docx,
      { markdown: 'Plain English text' },
      { session },
    )
    expect(await documentXml(pathOf(english))).not.toContain('<w:bidi/>')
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
              ['Total', { formula: 'SUM(B2:B3)' }],
              ['Double', { formula: '=B4*2' }],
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
    expect(costs?.getCell('B5').value).toMatchObject({ formula: 'B4*2' })
    const notes = workbook.getWorksheet('Notes')
    expect(notes?.getCell('A1').value).toBe('plain')
    expect(notes?.getCell('B1').value).toBe(true)
    expect(notes?.views ?? []).toHaveLength(0)
  })

  it('writes ISO dates and date formulas as real Excel dates', async () => {
    const result = await executeTool(
      document_xlsx,
      {
        filename: 'dates',
        sheets: [
          {
            name: 'A',
            rows: [
              [
                '2026-03-01',
                { formula: 'TODAY()+30' },
                { formula: 'DATE(2026,3,1)' },
                '2026-02-30',
              ],
            ],
          },
        ],
      },
      { session },
    )
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(asExcelBuffer(readFileSync(pathOf(result))))
    const sheet = workbook.getWorksheet('A')
    expect(sheet?.getCell('A1').numFmt).toBe('yyyy-mm-dd')
    const value = sheet?.getCell('A1').value
    expect(value instanceof Date).toBe(true)
    if (!(value instanceof Date)) throw new Error('not a date')
    expect(value.toISOString().slice(0, 10)).toBe('2026-03-01')
    expect(sheet?.getCell('B1').numFmt).toBe('yyyy-mm-dd')
    expect(sheet?.getCell('B1').value).toMatchObject({ formula: 'TODAY()+30' })
    expect(sheet?.getCell('C1').numFmt).toBe('yyyy-mm-dd')
    expect(sheet?.getCell('D1').value).toBe('2026-02-30')
  })

  it('shows only formulas that give a date as dates', async () => {
    const formats: Array<[string, string | undefined]> = [
      ['TODAY()+30', 'yyyy-mm-dd'],
      ['30+TODAY()', 'yyyy-mm-dd'],
      ['=TODAY()-7', 'yyyy-mm-dd'],
      ['TODAY()+B2', 'yyyy-mm-dd'],
      ['EDATE(DATE(2026,3,1),1)', 'yyyy-mm-dd'],
      ['IF(B2="","",TODAY()+30)', 'yyyy-mm-dd'],
      ['IFERROR(DATEVALUE(B2),"")', 'yyyy-mm-dd'],
      ['NOW()', 'yyyy-mm-dd hh:mm'],
      ['YEAR(TODAY())', undefined],
      ['TODAY()-B2', undefined],
      ['DATE(2026,3,1)-DATE(2026,1,1)', undefined],
      ['NETWORKDAYS(B2,TODAY())', undefined],
      ['DATEDIF(B2,TODAY(),"d")', undefined],
      ['IF(B2<TODAY(),100,50)', undefined],
      ['COUNTIF(B2:B9,"<"&TODAY())', undefined],
      ['(TODAY()-B2)/7', undefined],
      ['TEXT(TODAY(),"yyyy")', undefined],
    ]
    const result = await executeTool(
      document_xlsx,
      {
        filename: 'date-formulas',
        sheets: [
          { name: 'A', rows: formats.map(([formula]) => [{ formula }]) },
        ],
      },
      { session },
    )
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(asExcelBuffer(readFileSync(pathOf(result))))
    const sheet = workbook.getWorksheet('A')
    expect(
      formats.map(([formula], index) => [
        formula,
        sheet?.getCell(`A${index + 1}`).numFmt,
      ]),
    ).toEqual(formats)
  })

  it('shows a formula over cells that hold dates as a date', async () => {
    const DATE = 'yyyy-mm-dd'
    const formats: Array<[string, string | undefined]> = [
      ['A2+30', DATE],
      ['=$A$2+B2', DATE],
      ['A2-7', DATE],
      ['A2-B2', DATE],
      ['A2', DATE],
      ['MAX(A2:A3)', DATE],
      ['MIN(A2,A3)', DATE],
      ['MAX(A1:A4)', DATE],
      ['IF(A3="","",A3+14)', DATE],
      ['IF(A2>A3,A2,A3)', DATE],
      ['D2+1', DATE],
      ['C2+1', 'yyyy-mm-dd hh:mm'],
      // A number of days, a plain number, or not certain.
      ['A3-A2', undefined],
      ['A2+A3', undefined],
      ['A2*2', undefined],
      ['B2+30', undefined],
      ['A9+30', undefined],
      ['MAX(A2:B3)', undefined],
      ['MAX(B2:B3)', undefined],
      ['IF(A2>A3,A2,0)', undefined],
      ['YEAR(A2)', undefined],
      ['E22+1', undefined],
      ['Other!A2+1', undefined],
    ]
    const header = ['Invoice', 'Days', 'Now', 'Due', 'Result']
    const first = ['2026-03-01', 14, { formula: 'NOW()' }, { formula: 'A2+B2' }]
    const second = ['2026-04-01', 30, null, null]
    const third = ['open', null, null, null]
    const result = await executeTool(
      document_xlsx,
      {
        filename: 'date-cells',
        sheets: [
          {
            name: 'A',
            header,
            rows: formats.map(([formula], index) => [
              ...([first, second, third][index] ?? [null, null, null, null]),
              { formula },
            ]),
          },
          {
            name: 'Chain',
            rows: [[{ formula: 'A2+1' }], [{ formula: 'A1+1' }]],
          },
        ],
      },
      { session },
    )
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(asExcelBuffer(readFileSync(pathOf(result))))
    const sheet = workbook.getWorksheet('A')
    expect(
      formats.map(([formula], index) => [
        formula,
        sheet?.getCell(`E${index + 2}`).numFmt,
      ]),
    ).toEqual(formats)
    // Wide enough for the date, or Excel shows ####.
    expect(sheet?.getColumn(4).width).toBeGreaterThanOrEqual(12)
    expect(workbook.getWorksheet('Chain')?.getCell('A1').numFmt).toBeUndefined()
  })

  it('wraps cells whose text has more than one line', async () => {
    const result = await executeTool(
      document_xlsx,
      { sheets: [{ name: 'A', rows: [['1 Main St\nOslo'], ['one line']] }] },
      { session },
    )
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(asExcelBuffer(readFileSync(pathOf(result))))
    const sheet = workbook.getWorksheet('A')
    expect(sheet?.getCell('A1').alignment?.wrapText).toBe(true)
    expect(sheet?.getCell('A2').alignment?.wrapText).toBeFalsy()
  })

  it('keeps text that starts with "=" as text and says so', async () => {
    const copied = ['=== Totals ===', '=HYPERLINK("http://x.test","Open")']
    const result = await executeTool(
      document_xlsx,
      { sheets: [{ name: 'S', rows: copied.map((cell) => [cell]) }] },
      { session },
    )
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(asExcelBuffer(readFileSync(pathOf(result))))
    const sheet = workbook.getWorksheet('S')
    expect([sheet?.getCell('A1').value, sheet?.getCell('A2').value]).toEqual(
      copied,
    )
    expect(JSON.stringify(result.content)).toContain(
      '2 cell(s) starting with \\"=\\" were saved as text',
    )
  })

  it('refuses whole numbers that would lose digits, asking for text', async () => {
    const big = JSON.parse('9007199254740993')
    for (const [tool, args] of [
      [document_csv, { filename: 'ids', rows: [[big]] }],
      [document_xlsx, { sheets: [{ name: 'S', rows: [[big]] }] }],
    ] as const) {
      const result = await executeTool(tool, args, { session })
      expect(result.isError).toBe(true)
      expect(JSON.stringify(result.content)).toContain('send long IDs as text')
    }
    const csv = await executeTool(
      document_csv,
      { filename: 'safe-ids', rows: [[9007199254740991]] },
      { session },
    )
    expect(readFileSync(pathOf(csv), 'utf8')).toBe('9007199254740991\r\n')
  })

  it('refuses a cell longer than Excel can hold and names it', async () => {
    const save = (cell: string) =>
      executeTool(
        document_xlsx,
        {
          sheets: [
            { name: 'First', rows: [['a']] },
            {
              name: 'Notes',
              header: ['Name', 'Text'],
              rows: [
                ['a', 'b'],
                ['c', cell],
              ],
            },
          ],
        },
        { session },
      )
    const refused = await save('x'.repeat(40_000))
    expect(refused.isError).toBe(true)
    expect((refused.content[0] as { text: string }).text).toContain(
      'cell B3 of sheet "Notes" has 40000 characters, and Excel allows 32767',
    )
    expect((await save('x'.repeat(32_767))).isError).toBeFalsy()
  })

  it('does not write a blank CSV line for an empty header list', async () => {
    const result = await executeTool(
      document_csv,
      { header: [], rows: [['a', 1]] },
      { session },
    )
    expect(readFileSync(pathOf(result), 'utf8')).toBe('a,1\r\n')
  })

  it('marks CSV files as UTF-8 so accents open right in Excel', async () => {
    const result = await executeTool(
      document_csv,
      { rows: [['\u00e9']], filename: 'bom' },
      { session },
    )
    const bytes = readFileSync(pathOf(result))
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
    expect(bytes.subarray(3).toString('utf8')).toBe('\u00e9\r\n')
    // Python reads the mark as part of the first column's name otherwise.
    expect((result.content[0] as { text: string }).text).toContain(
      'open it with encoding "utf-8-sig"',
    )
    const plain = await executeTool(
      document_csv,
      { header: ['Name'], rows: [['Ann']], filename: 'plain' },
      { session },
    )
    expect(readFileSync(pathOf(plain), 'latin1')).toBe('Name\r\nAnn\r\n')
    expect((plain.content[0] as { text: string }).text).not.toContain('utf-8')
  })

  it('writes RFC 4180 CSV', async () => {
    const result = await executeTool(
      document_csv,
      { header: ['a', 'b'], rows: [['x,y', 2]], filename: 'out' },
      { session },
    )
    expect(readFileSync(pathOf(result), 'utf8')).toBe('a,b\r\n"x,y",2\r\n')
  })

  it('writes a CSV without a blank first row when the header list is empty', async () => {
    const result = await executeTool(
      document_csv,
      {
        header: [],
        rows: [
          ['a', 1],
          ['b', 2],
        ],
        filename: 'hdr',
      },
      { session },
    )
    expect(readFileSync(pathOf(result), 'utf8')).toBe('a,1\r\nb,2\r\n')
  })

  it('writes copied formulas into a CSV as text and leaves other cells alone', async () => {
    const plain = ['-$1,200.00', '+1 (555) 010-1234', '@ada_l', -4.5, '-']
    const result = await executeTool(
      document_csv,
      {
        header: ['=1+1', 'b', 'c', 'd', 'e'],
        rows: [
          ['=HYPERLINK("http://x.test/?"&A1,"Open")', '@SUM(A1)', null],
          plain,
        ],
      },
      { session },
    )
    expect(readFileSync(pathOf(result), 'utf8')).toBe(
      [
        "'=1+1,b,c,d,e",
        `"'=HYPERLINK(""http://x.test/?""&A1,""Open"")",'@SUM(A1),`,
        '"-$1,200.00",+1 (555) 010-1234,@ada_l,-4.5,-',
        '',
      ].join('\r\n'),
    )
  })
})

describe('document_xlsx formula compatibility', () => {
  it('updates sheet references when a sheet name has to change', async () => {
    const result = await executeTool(
      document_xlsx,
      {
        sheets: [
          { name: 'Income/Expenses', rows: [[5]] },
          { name: 'Quarterly revenue by region and team', rows: [[7]] },
          { name: 'Data', rows: [[9]] },
          { name: 'SalesData', rows: [[1]] },
          {
            name: 'Sum',
            rows: [
              [{ formula: "'Income/Expenses'!A1" }],
              [
                {
                  formula: "'Quarterly revenue by region and team'!A1",
                },
              ],
              [{ formula: "SUM('Income/Expenses:Data'!A1)" }],
              [{ formula: 'SalesData!A1+Data!A1' }],
              [
                {
                  formula: '= "see \'Income/Expenses\'!" & Income/Expenses!A1',
                },
              ],
            ],
          },
        ],
      },
      { session },
    )
    const path = pathOf(result)
    const zip = await JSZip.loadAsync(readFileSync(path))
    const workbookXml =
      (await zip.file('xl/workbook.xml')?.async('string')) ?? ''
    expect(workbookXml).toContain('name="Income Expenses"')
    expect(workbookXml).toContain('name="Quarterly revenue by region and"')
    const sheetXml = (
      (await zip.file('xl/worksheets/sheet5.xml')?.async('string')) ?? ''
    )
      .replace(/&apos;/g, "'")
      .replace(/&quot;/g, '"')
    expect(sheetXml).toContain("'Income Expenses'!A1")
    expect(sheetXml).toContain("'Quarterly revenue by region and'!A1")
    expect(sheetXml).toContain("SUM('Income Expenses:Data'!A1)")
    expect(sheetXml).toContain('SalesData!A1+Data!A1')
    // String literal must not be rewritten.
    expect(sheetXml).toMatch(/"see 'Income\/Expenses'!"/)
    // Ref outside the string must be rewritten.
    expect(sheetXml).toMatch(/&amp;\s*'Income Expenses'!A1/)
    expect(JSON.stringify(result.content)).toContain('Income Expenses')
    expect(JSON.stringify(result.content)).toContain(
      'Quarterly revenue by region and',
    )
  })

  it('writes newer Excel functions with their _xlfn prefix', async () => {
    const functions = [
      ['XLOOKUP', 'XLOOKUP(1,A:A,B:B)', '_xlfn.XLOOKUP'],
      ['IFS', 'IFS(A1>0,1,A1=0,0)', '_xlfn.IFS'],
      ['TEXTJOIN', 'TEXTJOIN(",",TRUE,A:A)', '_xlfn.TEXTJOIN'],
      ['MAXIFS', 'MAXIFS(B:B,A:A,"x")', '_xlfn.MAXIFS'],
      ['FILTER', 'FILTER(A1:B9,C1:C9>0)', '_xlfn._xlws.FILTER'],
    ]
    for (const [name, formula, prefixed] of functions) {
      const result = await executeTool(
        document_xlsx,
        {
          filename: name,
          sheets: [{ name: 'S', rows: [[{ formula }]] }],
        },
        { session },
      )
      const zip = await JSZip.loadAsync(readFileSync(pathOf(result)))
      const sheetXml =
        (await zip.file('xl/worksheets/sheet1.xml')?.async('string')) ?? ''
      expect(sheetXml).toContain(`<f>${prefixed}(`)
    }
  })
})

describe('document_pptx', () => {
  it('lays out Arabic text right to left in slides', async () => {
    const result = await executeTool(
      document_pptx,
      {
        title: 'تقرير الربع الثالث',
        slides: [
          {
            title: 'مقدمة',
            bullets: ['أول بند.', 'ثاني بند!'],
          },
        ],
      },
      { session },
    )
    const zip = await JSZip.loadAsync(readFileSync(pathOf(result)))
    for (const part of ['ppt/slides/slide1.xml', 'ppt/slides/slide2.xml']) {
      const xml = (await zip.file(part)?.async('string')) ?? ''
      expect(xml).toContain('rtl="1"')
      expect(xml).toContain('rtlCol="1"')
      expect(xml).toContain('algn="r"')
    }
    const english = await executeTool(
      document_pptx,
      { title: 'Report', slides: [{ title: 'Intro', bullets: ['One'] }] },
      { session },
    )
    const englishZip = await JSZip.loadAsync(readFileSync(pathOf(english)))
    const englishSlide =
      (await englishZip.file('ppt/slides/slide2.xml')?.async('string')) ?? ''
    expect(englishSlide).not.toContain('rtl="1"')
    expect(englishSlide).not.toContain('rtlCol="1"')
  })

  it('shrinks bullets that would run off the bottom of the slide', async () => {
    const twelve = await executeTool(
      document_pptx,
      {
        title: 'Many',
        slides: [
          {
            title: 'Twelve points',
            bullets: Array.from(
              { length: 12 },
              (_, index) => `Point number ${index + 1}`,
            ),
          },
        ],
      },
      { session },
    )
    const twelveZip = await JSZip.loadAsync(readFileSync(pathOf(twelve)))
    const twelveSlide =
      (await twelveZip.file('ppt/slides/slide2.xml')?.async('string')) ?? ''
    expect(twelveSlide).toContain('sz="1400"')
    expect(twelveSlide).not.toContain('sz="1800"')

    const long = Array.from(
      { length: 7 },
      () =>
        'This is a fairly long bullet point that keeps going so that it wraps onto more than one line on the slide and takes up room in the box.',
    )
    const wrapped = await executeTool(
      document_pptx,
      {
        title: 'Long',
        slides: [{ title: 'Seven long points', bullets: long }],
      },
      { session },
    )
    const wrappedZip = await JSZip.loadAsync(readFileSync(pathOf(wrapped)))
    const wrappedSlide =
      (await wrappedZip.file('ppt/slides/slide2.xml')?.async('string')) ?? ''
    expect(wrappedSlide).toContain('sz="1200"')
    expect(wrappedSlide).not.toContain('sz="1800"')
  })

  /** Text and font sizes of each slide, the cover first. */
  async function slidesOf(result: ToolResult) {
    const zip = await JSZip.loadAsync(readFileSync(pathOf(result)))
    const slides: Array<{ text: string; sizes: number[] }> = []
    for (let number = 1; ; number++) {
      const xml = await zip
        .file(`ppt/slides/slide${number}.xml`)
        ?.async('string')
      if (xml === undefined) return slides
      slides.push({
        text: [...xml.matchAll(/<a:t>([^<]*)<\/a:t>/g)]
          .map((match) => match[1])
          .join(' '),
        sizes: [...xml.matchAll(/sz="(\d+)"/g)].map((match) => +match[1] / 100),
      })
    }
  }
  const words = (count: number, name: string) =>
    Array.from({ length: count }, (_, index) => `${name}${index + 1}`)

  it('goes on on a further slide when bullets do not fit at a readable size', async () => {
    const bullets = words(12, 'START').map(
      (start, index) =>
        `${start} ${'The regional teams agreed on the new process. '.repeat(6)}END${index + 1}`,
    )
    const result = await executeTool(
      document_pptx,
      {
        title: 'Deck',
        slides: [
          { title: 'Agreed points', bullets, notes: 'Say hello' },
          { title: 'Next' },
        ],
      },
      { session },
    )
    const slides = await slidesOf(result)
    expect(slides.length).toBeGreaterThan(3)
    expect(slides[1].text).toStartWith('Agreed points START1 ')
    for (const slide of slides.slice(2, -1)) {
      expect(slide.text).toStartWith('Agreed points (continued) START')
    }
    const all = slides.map((slide) => slide.text).join(' ')
    for (const mark of [...words(12, 'START'), ...words(12, 'END')]) {
      expect(all).toMatch(new RegExp(`\\b${mark}\\b`))
    }
    // The page number is the only small text, and counts every slide.
    slides.slice(1).forEach(({ text, sizes }, index) => {
      expect(new Set(sizes.filter((size) => size < 12))).toEqual(new Set([10]))
      expect(text).toEndWith(` ${index + 1}`)
    })
    expect(result.structuredContent).toMatchObject({ slides: slides.length })
    expect((result.content[0] as { text: string }).text).toContain(
      `${slides.length - 3} slide(s) marked "(continued)"`,
    )
  })

  it('keeps every word of a bullet, heading or deck title too long for a slide', async () => {
    const result = await executeTool(
      document_pptx,
      {
        title: words(300, 'deck').join(' '),
        subtitle: words(400, 'sub').join(' '),
        slides: [
          {
            title: words(200, 'head').join(' '),
            bullets: [words(900, 'point').join(' '), '\u4e00'.repeat(2000)],
          },
        ],
      },
      { session },
    )
    const slides = await slidesOf(result)
    const all = slides.map((slide) => slide.text).join(' ')
    const shown = new Set(all.split(/[\s\u2026]+/))
    const lost = [
      ...words(300, 'deck'),
      ...words(400, 'sub'),
      ...words(200, 'head'),
      ...words(900, 'point'),
    ].filter((word) => !shown.has(word))
    expect(lost).toEqual([])
    expect(all.match(/\u4e00/g)).toHaveLength(2000)
    const small = slides.flatMap(({ sizes }) => sizes).filter((n) => n < 12)
    expect(new Set(small)).toEqual(new Set([10]))
  })

  it('gives capitals the room they take', async () => {
    const slideCount = async (bullet: string) => {
      const result = await executeTool(
        document_pptx,
        { title: 'Deck', slides: [{ title: 'Points', bullets: [bullet] }] },
        { session },
      )
      return (await slidesOf(result)).length
    }
    const text = 'warning maximum workload management '.repeat(33)
    expect(await slideCount(text)).toBe(2)
    expect(await slideCount(text.toUpperCase())).toBe(3)
  })

  it('shrinks a long deck title instead of running off the first slide', async () => {
    const coverOf = async (title: string) => {
      const result = await executeTool(
        document_pptx,
        { title, slides: [{ title: 'Intro' }] },
        { session },
      )
      const slides = await slidesOf(result)
      expect(slides).toHaveLength(2)
      expect(slides[0].text).toBe(title)
      return slides[0].sizes[0]
    }
    expect(await coverOf('Quarterly review')).toBe(40)
    const long = await coverOf(words(40, 'word').join(' '))
    expect(long).toBeLessThan(40)
    expect(long).toBeGreaterThanOrEqual(18)
  })

  it('gives wide characters the room they take', async () => {
    const sizeOf = async (bullet: string) => {
      const result = await executeTool(
        document_pptx,
        {
          title: 'Wide',
          slides: [
            {
              title: 'Points',
              bullets: Array.from({ length: 6 }, () => bullet),
            },
          ],
        },
        { session },
      )
      const zip = await JSZip.loadAsync(readFileSync(pathOf(result)))
      const slide = await zip.file('ppt/slides/slide2.xml')?.async('string')
      const run = (slide ?? '')
        .split('<a:r>')
        .find((part) => part.includes(bullet))
      return Number(/sz="(\d+)"/.exec(run ?? '')?.[1])
    }
    expect(await sizeOf('a'.repeat(60))).toBe(1800)
    expect(await sizeOf('\u4e00'.repeat(60))).toBeLessThan(1800)
  })

  it('shrinks a long slide heading so the accent line does not cross it', async () => {
    const title =
      'A long slide heading that goes on for a while because the model likes to write complete sentences as slide headings instead of short ones, really'
    const result = await executeTool(
      document_pptx,
      { title: 'Long', slides: [{ title, bullets: ['One'] }] },
      { session },
    )
    const zip = await JSZip.loadAsync(readFileSync(pathOf(result)))
    const slide =
      (await zip.file('ppt/slides/slide2.xml')?.async('string')) ?? ''
    expect(slide).toContain('A long slide heading')
    expect(slide).not.toContain('sz="2800"')
    const sizes = [...slide.matchAll(/sz="(\d+)"/g)].map((match) =>
      Number(match[1]),
    )
    expect(Math.max(...sizes)).toBeLessThan(2800)
    expect(Math.max(...sizes)).toBeGreaterThanOrEqual(1200)

    const short = await executeTool(
      document_pptx,
      { title: 'Short', slides: [{ title: 'Intro' }] },
      { session },
    )
    const shortZip = await JSZip.loadAsync(readFileSync(pathOf(short)))
    const shortSlide =
      (await shortZip.file('ppt/slides/slide2.xml')?.async('string')) ?? ''
    expect(shortSlide).toContain('sz="2800"')
  })

  it('replaces control characters so the slide XML stays valid', async () => {
    const result = await executeTool(
      document_pptx,
      {
        title: 'A\u000bB',
        slides: [
          {
            title: 'x\u000by',
            bullets: ['a\u000bb', 'c\u001bd'],
            notes: 'n\u000bm',
          },
        ],
      },
      { session },
    )
    const zip = await JSZip.loadAsync(readFileSync(pathOf(result)))
    const parts = [
      'docProps/core.xml',
      'ppt/slides/slide1.xml',
      'ppt/slides/slide2.xml',
      'ppt/notesSlides/notesSlide2.xml',
    ]
    for (const part of parts) {
      const xml = (await zip.file(part)?.async('string')) ?? ''
      expect(xml).not.toBe('')
      expect(
        [...xml].some((character) => {
          const code = character.charCodeAt(0)
          return code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d
        }),
      ).toBe(false)
    }
    const slide =
      (await zip.file('ppt/slides/slide2.xml')?.async('string')) ?? ''
    expect(slide).toContain('x')
    expect(slide).toContain('y')
    expect(slide).toContain('a')
    expect(slide).toContain('b')
    expect(slide).toContain('c')
    expect(slide).toContain('d')
  })
})
