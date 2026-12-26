import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import {
  PDFDocument,
  PDFName,
  StandardFonts,
  setTextRenderingMode,
} from 'pdf-lib'
import { parseCsv } from '../tools/fill-plan'
import { extractDocument, UnsupportedDocumentError } from './extract'
import { readImageDimensions } from './image'
import { parseInvoiceText } from './invoice'
import {
  foldCyrillicHomoglyphs,
  layoutOcrLines,
  ocrEngineForPlatform,
} from './ocr'
import { decodeText } from './text'

const isMac = process.platform === 'darwin'
let workDir = ''

beforeAll(() => {
  workDir = mkdtempSync(join(tmpdir(), 'roo-documents-test-'))
})
afterAll(() => {
  rmSync(workDir, { recursive: true, force: true })
})

/** Renders lines of text into a PNG with AppKit, so OCR has a real raster to read. */
function renderTextPng(lines: string[]): Uint8Array {
  const out = join(workDir, `text-${Date.now()}.png`)
  const script = `
ObjC.import('AppKit');
function run(argv) {
  const lines = JSON.parse(argv[1]);
  const w = 1400, h = 140 + lines.length * 100;
  const rep = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(null, w, h, 8, 4, true, false, $.NSDeviceRGBColorSpace, 0, 0);
  $.NSGraphicsContext.saveGraphicsState;
  $.NSGraphicsContext.setCurrentContext($.NSGraphicsContext.graphicsContextWithBitmapImageRep(rep));
  $.NSColor.whiteColor.setFill;
  $.NSRectFill($.NSMakeRect(0, 0, w, h));
  const attrs = $.NSDictionary.dictionaryWithObjectsForKeys($([$.NSFont.systemFontOfSize(44), $.NSColor.blackColor]), $([$.NSFontAttributeName, $.NSForegroundColorAttributeName]));
  lines.forEach((t, i) => $(t).drawAtPointWithAttributes($.NSMakePoint(40, h - 110 - i * 100), attrs));
  $.NSGraphicsContext.restoreGraphicsState;
  rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({})).writeToFileAtomically(argv[0], true);
}`
  execFileSync('osascript', [
    '-l',
    'JavaScript',
    '-e',
    script,
    out,
    JSON.stringify(lines),
  ])
  return new Uint8Array(readFileSync(out))
}

async function textPdf(pages: string[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  for (const text of pages) {
    const page = doc.addPage([612, 792])
    text.split('\n').forEach((line, index) => {
      page.drawText(line, { x: 50, y: 740 - index * 20, size: 12, font })
    })
  }
  return await doc.save()
}

async function scannedPdf(
  png: Uint8Array,
  pageCount: number,
): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  const image = await doc.embedPng(png)
  for (let index = 0; index < pageCount; index++) {
    const page = doc.addPage([612, 792])
    page.drawImage(image, {
      x: 20,
      y: 450,
      width: 572,
      height: 572 * (image.height / image.width),
    })
  }
  return await doc.save()
}

const STAMP =
  'Case 1:26-cv-01234 Document 5 Filed 01/02/26 Page 1 of 1 PageID 77'

/** A page-sized picture (in strips, if asked) under the given printed text. */
async function pictureWithText(
  png: Uint8Array,
  text: string,
  { strips = 1, share = 1, hidden = false } = {},
): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  const image = await doc.embedPng(png)
  const page = doc.addPage([612, 792])
  const height = (792 * share) / strips
  for (let strip = 0; strip < strips; strip++) {
    page.drawImage(image, { x: 0, y: strip * height, width: 612, height })
  }
  if (hidden) page.pushOperators(setTextRenderingMode(3))
  page.drawText(text, { x: 40, y: 775, size: 10, font, maxWidth: 540 })
  return await doc.save()
}

describe('extractDocument: scans with a printed stamp', () => {
  const dot = new Uint8Array(
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    ),
  )
  const read = async (bytes: Uint8Array) =>
    await extractDocument({ bytes, name: 'filing.pdf' }, { ocr: false })

  it('sees that a page with a stamp is a scan', async () => {
    for (const strips of [1, 3, 20]) {
      const result = await read(await pictureWithText(dot, STAMP, { strips }))
      expect(result.ocr.status).toBe('unavailable')
      expect(result.notes[0]).toContain('1 of 1 pages')
      expect(result.text).toBe(STAMP)
    }
  })

  it('leaves pages alone whose text is the content', async () => {
    const pages = [
      await pictureWithText(dot, STAMP, { share: 0.3 }),
      await pictureWithText(dot, STAMP, { hidden: true }),
      await pictureWithText(dot, 'A long letter on printed paper. '.repeat(20)),
    ]
    for (const page of pages) {
      const result = await read(page)
      expect(result.ocr.status).toBe('not-needed')
      expect(result.notes).toEqual([])
    }
  })
})

describe('extractDocument: text formats', () => {
  it('reads a text-layer PDF page by page without OCR', async () => {
    const bytes = await textPdf([
      'Quarterly report\nRevenue grew 12 percent across all regions this quarter.',
      'Second page with the appendix and the detailed methodology notes.',
    ])
    const result = await extractDocument({ bytes, name: 'report.pdf' })
    expect(result.format).toBe('pdf')
    expect(result.pageCount).toBe(2)
    expect(result.ocr.status).toBe('not-needed')
    expect(result.text).toContain('--- Page 1 ---')
    expect(result.text).toContain('Revenue grew 12 percent')
    expect(result.text).toContain('detailed methodology')
  })

  it('reads DOCX paragraphs and tables', async () => {
    const zip = new JSZip()
    zip.file(
      'word/document.xml',
      '<w:document><w:body><w:p><w:r><w:t>Hello &amp; welcome</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Item</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Price</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>',
    )
    const bytes = await zip.generateAsync({ type: 'uint8array' })
    const result = await extractDocument({ bytes, name: 'letter.docx' })
    expect(result.format).toBe('docx')
    expect(result.text).toContain('Hello & welcome')
    expect(result.text).toMatch(
      /Item\s*\n?\s*\tPrice|Item\n\tPrice|Item\tPrice/,
    )
  })

  it('keeps the cells of a DOCX table row on one line', async () => {
    const cell = (...lines: string[]) =>
      `<w:tc><w:tcPr/>${lines.map((line) => `<w:p><w:r><w:t>${line}</w:t></w:r></w:p>`).join('')}</w:tc>`
    const zip = new JSZip()
    zip.file(
      'word/document.xml',
      `<w:document><w:body><w:tbl><w:tr>${cell('Item')}${cell('')}${cell('Price')}</w:tr><w:tr>${cell('Tea')}${cell('hot', 'cold')}${cell('3')}</w:tr></w:tbl></w:body></w:document>`,
    )
    const bytes = await zip.generateAsync({ type: 'uint8array' })
    const result = await extractDocument({ bytes, name: 'prices.docx' })
    expect(result.text).toBe('Item\t\tPrice\nTea\thot\u2028cold\t3')
  })

  it('keeps DOCX columns with an empty first cell, bookmarks and tab stops', async () => {
    const run = (text: string) => `<w:r><w:t>${text}</w:t></w:r>`
    const zip = new JSZip()
    zip.file(
      'word/document.xml',
      `<w:document><w:body><w:tbl><w:tr><w:tc><w:p w:rsidR="1"/></w:tc><w:tc><w:p>${run('Q1')}</w:p><w:p/></w:tc><w:tc><w:p>${run('Q2')}</w:p></w:tc></w:tr><w:tr><w:tc><w:p>${run('Tea')}</w:p><w:bookmarkEnd w:id="0"/></w:tc><w:tc><w:sdt><w:sdtContent><w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr>${run('1')}</w:p></w:sdtContent></w:sdt></w:tc><w:tc><w:p>${run('2')}</w:p></w:tc></w:tr></w:tbl><w:p>${run('After')}</w:p></w:body></w:document>`,
    )
    const bytes = await zip.generateAsync({ type: 'uint8array' })
    const result = await extractDocument({ bytes, name: 'sales.docx' })
    expect(result.text).toBe('\tQ1\tQ2\nTea\t1\t2\n\nAfter')
  })

  it('reads XLSX sheets as CSV with sparse columns kept aligned', async () => {
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('Costs')
    sheet.getCell('A1').value = 'Item'
    sheet.getCell('C1').value = 'Amount'
    sheet.getCell('A2').value = 'Paper, A4'
    sheet.getCell('C2').value = 12.5
    workbook.addWorksheet('Notes').getCell('B2').value = 'checked'
    const bytes = new Uint8Array(await workbook.xlsx.writeBuffer())
    const result = await extractDocument({ bytes, name: 'costs.xlsx' })
    expect(result.format).toBe('xlsx')
    expect(result.pageCount).toBe(2)
    expect(result.text).toContain(
      '--- Sheet: Costs ---\nItem,,Amount\n"Paper, A4",,12.5',
    )
    expect(result.text).toContain('--- Sheet: Notes ---\n,checked')
  })

  it('reads XLSX dates as dates, not as day counts', async () => {
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('Bills')
    sheet.addRow([
      new Date('2026-12-24T00:00:00Z'),
      new Date('2026-12-24T15:30:00Z'),
      46380,
      0.25,
      0.75,
      1.5,
    ])
    sheet.getCell('B1').numFmt = 'dd/mm/yyyy hh:mm'
    sheet.getCell('C1').numFmt = '#,##0.00 "days"'
    sheet.getCell('D1').numFmt = '0%'
    sheet.getCell('E1').numFmt = 'h:mm AM/PM'
    sheet.getCell('F1').numFmt = '[h]:mm'
    const bytes = new Uint8Array(await workbook.xlsx.writeBuffer())
    const result = await extractDocument({ bytes, name: 'bills.xlsx' })
    expect(result.text).toContain(
      '\n2026-12-24,2026-12-24 15:30,46380,0.25,18:00,1.5',
    )
  })

  /** A workbook whose cells have these [value, number format] pairs in column A. */
  async function numbersXlsx(
    cells: Array<[value: number, format: string]>,
    { from1904 = false, dxfs = '' } = {},
  ): Promise<string> {
    const zip = new JSZip()
    zip.file(
      'xl/workbook.xml',
      `<workbook><workbookPr${from1904 ? ' date1904="1"' : ''}/></workbook>`,
    )
    zip.file(
      'xl/styles.xml',
      `<styleSheet><numFmts>${cells.map(([, format], index) => `<numFmt numFmtId="${164 + index}" formatCode="${format}"/>`).join('')}</numFmts><cellXfs>${cells.map((_, index) => `<xf numFmtId="${164 + index}"/>`).join('')}</cellXfs>${dxfs}</styleSheet>`,
    )
    zip.file(
      'xl/worksheets/sheet1.xml',
      `<worksheet><sheetData>${cells.map(([value], index) => `<row r="${index + 1}"><c r="A${index + 1}" s="${index}"><v>${value}</v></c></row>`).join('')}</sheetData></worksheet>`,
    )
    const bytes = await zip.generateAsync({ type: 'uint8array' })
    const result = await extractDocument({ bytes, name: 'times.xlsx' })
    return result.text.replace(/^.*\n/, '')
  }

  it('keeps the seconds of an XLSX time and their fractions', async () => {
    const seconds = (value: number) => value / 86_400
    expect(
      await numbersXlsx([
        [seconds(59.98), 'mm:ss.00;@'],
        [seconds(60.02), 'mm:ss.00;@'],
        [seconds(83.456), 'mm:ss.000'],
        [seconds(9.58), 'm:ss.00'],
        [seconds(300), 'mm:ss;@'],
        [seconds(307), 'mm:ss;@'],
        [46380 + seconds(55_800), 'dd/mm/yyyy hh:mm:ss'],
        [46380 + seconds(55_800.25), 'dd/mm/yyyy hh:mm'],
      ]),
    ).toBe(
      [
        '00:00:59.98',
        '00:01:00.02',
        '00:01:23.456',
        '00:00:09.58',
        '00:05:00',
        '00:05:07',
        '2026-12-24 15:30:00',
        '2026-12-24 15:30:00.25',
      ].join('\n'),
    )
  })

  it('reads an XLSX number with a unit as a number', async () => {
    const formats = [
      '#,##0.00 USD',
      '#,##0.00 CHF',
      '#,##0 DKK',
      'HUF #,##0',
      'Rs #,##0.00',
      '0 km',
      '0 mg',
      '0.0 lbs',
      '0.0 hrs',
      '0 days',
      '#,##0 pcs',
      '0.0,,M',
      '??? d',
      'Standard',
      // Letters that are no part of the format, as Excel writes them.
      '0\\ \\d',
      '\\d\\a\\y 0',
      '[Red]0',
      '[$USD] #,##0.00',
      '[$$-409]#,##0.00',
      '_-* #,##0.00\\ [$€-407]_-;@_-',
    ]
    expect(await numbersXlsx(formats.map((format) => [1234.5, format]))).toBe(
      formats.map(() => '1234.5').join('\n'),
    )
  })

  it('reads XLSX dates in every way to write them', async () => {
    const formats = [
      'DD.MM.YYYY',
      'yyyymmdd',
      'mmm-yy',
      'yyyy',
      '[$-407]d. mmmm yyyy;@',
      '[$-F800]dddd\\,\\ mmmm\\ dd\\,\\ yyyy',
      '[Red]dd/mm/yyyy;@',
      '&quot;Day&quot; dd/mm/yyyy',
      'dd/mm/yyyy \\U\\T\\C',
      'yyyy年m月d日',
      '[$-411]ggge&quot;年&quot;m&quot;月&quot;d&quot;日&quot;',
      'TT.MM.JJJJ',
      'jj/mm/aaaa',
    ]
    expect(await numbersXlsx(formats.map((format) => [46380, format]))).toBe(
      formats.map(() => '2026-12-24').join('\n'),
    )
  })

  it('leaves a negative XLSX number as it is', async () => {
    expect(
      await numbersXlsx([
        [-1, 'yyyy-mm-dd'],
        [-0.5, 'h:mm'],
      ]),
    ).toBe('-1\n-0.5')
  })

  it('reads an XLSX invoice whose amounts have a unit', async () => {
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('Invoice')
    sheet.addRow(['Invoice No', 'INV-77'])
    sheet.addRow(['Invoice date', new Date('2026-12-24T00:00:00Z')])
    sheet.addRow(['Subtotal', 1000])
    sheet.addRow(['Total due', 1234.5])
    for (const cell of ['B3', 'B4']) sheet.getCell(cell).numFmt = '#,##0.00 USD'
    const bytes = new Uint8Array(await workbook.xlsx.writeBuffer())
    const { text } = await extractDocument({ bytes, name: 'invoice.xlsx' })
    expect(parseInvoiceText(text)).toMatchObject({
      invoiceNumber: 'INV-77',
      issueDate: { iso: '2026-12-24' },
      total: 1234.5,
    })
  })

  it('does not read an XLSX amount by a conditional date format', async () => {
    expect(
      await numbersXlsx([[46380, '#,##0.00 &quot;€&quot;']], {
        dxfs: '<dxfs><dxf><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/></dxf></dxfs>',
      }),
    ).toBe('46380')
  })

  it('reads XLSX dates at the ends of the calendar and long durations', async () => {
    const day = 'yyyy-mm-dd'
    expect(
      await numbersXlsx([
        [0, day],
        [1, day],
        [61, day],
        [2958465, day],
        [2958466, day],
        [9999999, day],
        [26.25 / 24, 'h:mm'],
      ]),
    ).toBe('0\n1900-01-01\n1900-03-01\n9999-12-31\n2958466\n9999999\n26:15')
    expect(
      await numbersXlsx(
        [
          [0, day],
          [0.5, 'h:mm'],
        ],
        { from1904: true },
      ),
    ).toBe('1904-01-01\n12:00')
  })

  it('shows an XLSX formula that has no saved result', async () => {
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('Sum')
    sheet.addRow([2, { formula: 'IF(A1<3,A1*2,0)' }])
    sheet.addRow([3, { formula: 'A2*2', result: 6 }])
    const bytes = new Uint8Array(await workbook.xlsx.writeBuffer())
    const result = await extractDocument({ bytes, name: 'sum.xlsx' })
    expect(result.text).toContain('\n2,"=IF(A1<3,A1*2,0)"\n3,6')
  })

  /** A workbook with one sheet that holds these `<row>` elements. */
  async function sheetXlsx(rows: string): Promise<Uint8Array> {
    const zip = new JSZip()
    zip.file(
      'xl/worksheets/sheet1.xml',
      `<worksheet><sheetData>${rows}</sheetData></worksheet>`,
    )
    return await zip.generateAsync({ type: 'uint8array' })
  }

  it('takes an empty XLSX value for no result, except an empty text', async () => {
    const bytes = await sheetXlsx(
      '<row r="1"><c r="A1"><f>B2*C2</f><v></v></c><c r="B1"><f>B3</f><v/></c><c r="C1" t="str"><f>IF(1,"","x")</f><v></v></c><c r="D1"><f>1+1</f><v>2</v></c></row>',
    )
    const result = await extractDocument({ bytes, name: 'x.xlsx' })
    expect(result.text).toBe('--- Sheet: Sheet1 ---\n=B2*C2,=B3,,2')
    expect([...(result.formulas ?? [])]).toEqual(['=B2*C2', '=B3'])
  })

  it('shows a filled-down XLSX formula for each cell it stands in', async () => {
    const bytes = await sheetXlsx(
      `<row r="2"><c r="D2"><f t="shared" ref="D2:E3" si="0">B2*$C$1+SUM(A:A)+LOG10(Tax!B2)&amp;"B2"&amp;'B2'!Z9</f></c><c r="E2"><f t="shared" si="0"/></c></row><row r="3"><c r="D3"><f t="shared" si="0"></f><v></v></c><c r="E3"><f t="shared" si="0"/><v>7</v></c></row>`,
    )
    const result = await extractDocument({ bytes, name: 'x.xlsx' })
    const rows = parseCsv(result.text)
    expect(rows[1]?.slice(3)).toEqual([
      `=B2*$C$1+SUM(A:A)+LOG10(Tax!B2)&"B2"&'B2'!Z9`,
      `=C2*$C$1+SUM(B:B)+LOG10(Tax!C2)&"B2"&'B2'!AA9`,
    ])
    expect(rows[2]?.slice(3)).toEqual([
      `=B3*$C$1+SUM(A:A)+LOG10(Tax!B3)&"B2"&'B2'!Z10`,
      '7',
    ])
  })

  it('reads PPTX slides in order', async () => {
    const zip = new JSZip()
    for (const [index, title] of ['Intro', 'Plan', 'Close'].entries()) {
      zip.file(
        `ppt/slides/slide${index + 1}.xml`,
        `<p:sld><a:p><a:r><a:t>${title}</a:t></a:r></a:p></p:sld>`,
      )
    }
    zip.file(
      'ppt/slides/slide10.xml',
      '<p:sld><a:p><a:r><a:t>Appendix</a:t></a:r></a:p></p:sld>',
    )
    const bytes = await zip.generateAsync({ type: 'uint8array' })
    const result = await extractDocument({ bytes, name: 'deck.pptx' })
    expect(result.pageCount).toBe(4)
    expect(result.text.indexOf('Close')).toBeLessThan(
      result.text.indexOf('Appendix'),
    )
    expect(result.text).toContain('--- Slide 4 ---\nAppendix')
  })

  it('keeps the cells of a PPTX table row on one line', async () => {
    const cell = (text: string) =>
      `<a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>${text}</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>`
    const zip = new JSZip()
    zip.file(
      'ppt/slides/slide1.xml',
      `<p:sld><a:p><a:r><a:t>Prices</a:t></a:r></a:p><a:tbl><a:tr>${cell('Item')}${cell('Price')}</a:tr><a:tr>${cell('Tea')}${cell('3')}</a:tr></a:tbl></p:sld>`,
    )
    const bytes = await zip.generateAsync({ type: 'uint8array' })
    const result = await extractDocument({ bytes, name: 'deck.pptx' })
    expect(result.text).toBe('--- Slide 1 ---\nPrices\nItem\tPrice\nTea\t3')
  })

  it('reads CSV, Markdown, JSON and HTML', async () => {
    const encode = (value: string) => new TextEncoder().encode(value)
    expect(
      (await extractDocument({ bytes: encode('a,b\n1,2'), name: 'x.csv' }))
        .text,
    ).toBe('a,b\n1,2')
    expect(
      (
        await extractDocument({
          bytes: encode('# Title\n\nBody'),
          name: 'x.md',
          mediaType: 'application/octet-stream',
        })
      ).format,
    ).toBe('markdown')
    expect(
      (
        await extractDocument({
          bytes: encode('{"a":1,"b":[2]}'),
          name: 'x.json',
        })
      ).text,
    ).toBe('{\n  "a": 1,\n  "b": [\n    2\n  ]\n}')
    const html = await extractDocument({
      bytes: encode(
        '<html><head><style>p{}</style><script>alert(1)</script></head><body><h1>Title</h1><p>One &amp; two</p></body></html>',
      ),
      name: 'page.html',
    })
    expect(html.text).toBe('Title\nOne & two')
  })

  it('refuses binary and legacy formats with a reason', async () => {
    await expect(
      extractDocument({
        bytes: new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0, 0, 0]),
        name: 'old.doc',
      }),
    ).rejects.toBeInstanceOf(UnsupportedDocumentError)
  })
})

describe('image helpers', () => {
  it('reads dimensions from headers', () => {
    const png = new Uint8Array(24)
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    new DataView(png.buffer).setUint32(16, 640)
    new DataView(png.buffer).setUint32(20, 480)
    expect(readImageDimensions(png)).toEqual({ width: 640, height: 480 })
  })

  it('lays out OCR boxes into rows and tab-separated columns', () => {
    const text = layoutOcrLines([
      { text: '$20.00', x: 0.8, y: 0.31, width: 0.1, height: 0.04 },
      { text: 'Widget A', x: 0.05, y: 0.3, width: 0.15, height: 0.04 },
      { text: 'Header', x: 0.05, y: 0.1, width: 0.2, height: 0.05 },
    ])
    expect(text).toBe('Header\nWidget A\t$20.00')
  })

  it('maps look-alike Cyrillic words back to Latin', () => {
    expect(foldCyrillicHomoglyphs('АСМЕ Supplies')).toBe('ACME Supplies')
    expect(foldCyrillicHomoglyphs('Привет')).toBe('Привет')
  })
})

describe.if(isMac)('extractDocument: native OCR on macOS', () => {
  const lines = [
    'ACME Supplies Ltd',
    'Invoice Number: INV-2026-0042',
    'Total Due: $1,234.56',
  ]

  it('reports the platform engine', () => {
    expect(ocrEngineForPlatform()).toBe('apple-vision')
  })

  it('OCRs an image and reports its dimensions', async () => {
    const png = renderTextPng(lines)
    const result = await extractDocument({
      bytes: png,
      name: 'scan.png',
      mediaType: 'image/png',
    })
    expect(result.format).toBe('image')
    expect(result.image).toEqual({ width: 1400, height: 440 })
    expect(result.ocr).toEqual({ status: 'used', engine: 'apple-vision' })
    expect(result.text).toContain('ACME Supplies')
    expect(result.text).toContain('INV-2026-0042')
    expect(result.text).toContain('$1,234.56')
  }, 60_000)

  it('OCRs the pages of an image-only PDF', async () => {
    const pdf = await scannedPdf(renderTextPng(lines), 2)
    const result = await extractDocument({ bytes: pdf, name: 'scanned.pdf' })
    expect(result.pageCount).toBe(2)
    expect(result.ocr.status).toBe('used')
    expect(result.ocr.pages).toEqual([1, 2])
    expect(result.text).toContain('--- Page 2 ---')
    expect(result.text.match(/INV-2026-0042/g)?.length).toBe(2)
  }, 60_000)

  it('reads a scan under its printed stamp', async () => {
    // Blank lines give the picture the shape of a page.
    const scan = renderTextPng([
      '',
      '',
      ...lines,
      'Page 1',
      ...Array(11).fill(''),
    ])
    const pdf = await pictureWithText(scan, STAMP)
    const result = await extractDocument({ bytes: pdf, name: 'filing.pdf' })
    expect(result.ocr.status).toBe('used')
    expect(result.text).toStartWith(STAMP)
    expect(result.text.match(/Filed/g)?.length).toBe(1)
    expect(result.text).toMatch(/^Page 1$/m)
    expect(result.text).toContain('INV-2026-0042')
    expect(result.text).toContain('$1,234.56')
  }, 60_000)

  it('skips OCR when asked and says so', async () => {
    const pdf = await scannedPdf(renderTextPng(lines), 1)
    const result = await extractDocument(
      { bytes: pdf, name: 'scanned.pdf' },
      { ocr: false },
    )
    expect(result.ocr.status).toBe('unavailable')
    expect(result.notes[0]).toContain('no text layer')
  })
})

describe.if(!isMac && process.platform !== 'win32')(
  'extractDocument: no OCR engine',
  () => {
    it('reports OCR as unavailable instead of inventing text', async () => {
      const png = new Uint8Array(24)
      png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      const result = await extractDocument({ bytes: png, name: 'x.png' })
      expect(result.ocr).toEqual({
        status: 'unavailable',
        detail: 'OCR unavailable on this platform',
      })
      expect(result.text).toBe('')
    })
  },
)

describe('decodeText', () => {
  it('reads accents in files saved in the older Windows encoding', () => {
    // What Excel's "CSV (Comma delimited)" and older Notepad files contain.
    const ansi = Buffer.from('Zo\xeb;Orl\xe9ans;10 \x80', 'latin1')
    expect(decodeText(ansi)).toBe('Zoë;Orléans;10 €')
  })

  it('reads a French capital before a no-break space', () => {
    // On their own these two bytes would also be one rare UTF-8 letter.
    const ansi = Buffer.from('Zo\xeb\r\nCAF\xc9\xa0! TR\xc8S\xa0?', 'latin1')
    expect(decodeText(ansi)).toBe('Zoë\r\nCAFÉ\xa0! TRÈS\xa0?')
  })

  // Bytes are written as Latin-1; every letter that is not UTF-8 is a gap.
  const visibleGaps = (text: string) => text.replace(/[\x80-\xff]/g, '\ufffd')

  it.each([
    ['old Mac, French', 'caf\x8e'],
    ['old Mac, German', '\x9fber Gr\x9fn'],
    ['old Mac, Spanish', 'coraz\x97n'],
    ['old Mac, English quotes', 'Don\xd5t say \xd2never\xd3'],
    ['DOS, Spanish', 'ni\xa4o'],
    ['DOS, Italian', 'La citt\x85 vecchia'],
    ['Polish', 'Prosz\xea wys\xb3a\xe6'],
    ['Polish, ISO', '\xa3\xf3d\xbc'],
    ['Czech', '\xfap\xecl \xef\xe1belsk\xe9'],
    ['Croatian', '\xe8a\xb9a'],
    ['Romanian', 'Cas\xe3 nou\xe3'],
    ['Russian', '\xd1\xf7\xb8\xf2'],
  ])('leaves gaps instead of wrong letters: %s', (_name, text) => {
    expect(decodeText(Buffer.from(text, 'latin1'))).toBe(visibleGaps(text))
  })

  it.each([
    ['old Mac, ohm', 'R1 = 10 \xbd'],
    ['old Mac, floor', '1\xbc piso'],
    ['old Mac, division', '8\xd64 = 2'],
    ['old Mac, bullet', '\xa51 first step'],
    ['old Mac, trademark', 'Amazon\xaa, Office 1\xaa'],
    ['old Mac, dash between capitals', 'NASA\xd1ESA'],
    ['old Mac, footnote', 'see note\xe0 on page 1'],
    ['old Mac, unit', '5 kg\xe1m'],
    ['old Mac, dots', '\xc9 and 1 more'],
    ['old Mac, difference', '\xc6t = 5 ms'],
    ['old Mac, Spanish days', '30 d\x92as, 500 \xbd, 4\xbc'],
    ['old Mac, Spanish word without a sign', 'pa\x92s, Par\x92s, m\x92as'],
    ['old Mac, Czech', 'Klepnut\x92m'],
    ['old Mac, Slovak', 're\xe4tartovan\x92m'],
    ['DOS, Danish capitals', 'L\x92S'],
    ['DOS, Finnish', '\x84iti ja tytt\x94'],
    ['Windows, unclear apostrophe', 'It\x92s \xbd'],
    ['DOS, micrograms', '5 \xe6g, 5 \xe6l, 1 \xe6s, \xe6sec'],
    ['DOS, floor', '1\xa7 1'],
    ['DOS, division', 'a\xf6b, total\xf6count, 5 \xf6 1'],
    ['DOS, at most', 'x \xf3 5, size\xf3limit'],
    ['DOS, range', 'min\xf3x\xf3max'],
    ['DOS, degrees before a word', '5 \xf8left, \xf8version'],
    ['DOS, torque', '25 N\xfam, 18 lb\xfaft'],
    ['old Mac, roughly', '\xc5text, \xd6version'],
    ['DOS, number sign', 'N\xf8 12'],
    ['DOS, cubic', '5 cm\xfc'],
    ['DOS, yen and cent', '\xbe100, 5\xbd'],
    ['DOS, angle', 'cos\xe9 = 0.5'],
    ['Windows, nothing but signs', '20 \xb0C, \xbd cup, \xa9 2024'],
  ])('leaves gaps instead of wrong signs: %s', (_name, text) => {
    expect(decodeText(Buffer.from(text, 'latin1'))).toBe(visibleGaps(text))
  })

  it('reads signs next to a word with a clear accent', () => {
    const text =
      'Gr\xf6\xdfe: 5 m\xb2, 20 \xb0C, \xbd l, \xa7 5, 3 \xd7 4, CAF\xc9'
    expect(decodeText(Buffer.from(text, 'latin1'))).toBe(text)
  })

  it('reads signs in English with an apostrophe inside a word', () => {
    const text = Buffer.from('Don\x92t add \xbd cup at 20 \xb0C', 'latin1')
    expect(decodeText(text)).toBe('Don’t add ½ cup at 20 °C')
  })

  it('checks a long file to its end', () => {
    const french = 'd\xe9j\xe0 vu\n'.repeat(20_000)
    const mixed = `${french}wys\xb3a\xe6\n`
    expect(decodeText(Buffer.from(french, 'latin1'))).toBe(french)
    expect(decodeText(Buffer.from(mixed, 'latin1'))).toBe(visibleGaps(mixed))
  })

  it.each([
    ['French', 'L’œuvre du siècle\xa0: «\xa0déjà vu\xa0», 20\xa0€'],
    ['German', '„Größe“ und Übermaß – schön…'],
    ['Spanish', '¿Dónde está el niño? ¡Allí, señor!'],
    ['Portuguese', 'Não há solução à vista, avó'],
    ['Italian', 'Perché la città è così'],
    ['Nordic', 'Blåbærsyltetøj, smörgås, hyvää päivää'],
    ['English', 'Don’t say “never” – 5‰ of Roo™ is naïve…'],
  ])('reads older Windows files in %s', (_name, text) => {
    const signs: Record<string, number> = {
      '€': 0x80,
      '„': 0x84,
      '…': 0x85,
      '‰': 0x89,
      '’': 0x92,
      '“': 0x93,
      '”': 0x94,
      '–': 0x96,
      '™': 0x99,
      œ: 0x9c,
    }
    const bytes = [...text].map((char) => signs[char] ?? char.charCodeAt(0))
    expect(decodeText(Buffer.from(bytes))).toBe(text)
  })

  it('keeps UTF-8 that was cut inside its only accent', () => {
    for (const text of ['un caf\u00e9', '\u20ac', 'say \u201c', '\u65e5']) {
      const cut = Buffer.from(text).subarray(0, -1)
      expect(decodeText(cut)).toBe(`${text.slice(0, -1)}\ufffd`)
    }
    // A Windows file may end in an accent just as well.
    expect(decodeText(Buffer.from('un caf\xe9', 'latin1'))).toBe('un café')
  })

  it('still reads UTF-8 with a damaged byte as UTF-8', () => {
    const damaged = Buffer.concat([Buffer.from('Zoë '), Buffer.from([0xff])])
    expect(decodeText(damaged)).toBe('Zoë \ufffd')
    const marked = Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0xff])
    expect(decodeText(marked)).toBe('a\ufffd')
  })

  it('keeps UTF-8 that contains the replacement character itself', () => {
    const text = 'lost: \ufffd'
    expect(decodeText(Buffer.from(text))).toBe(text)
    expect(decodeText(Buffer.from(`\ufeff${text}`))).toBe(text)
    // Also when the file was cut in the middle of another character.
    const cut = Buffer.concat([Buffer.from(text), Buffer.from([0xc3])])
    expect(decodeText(cut)).toBe(`${text}\ufffd`)
  })
})

describe('PDF forms', () => {
  it('reads the values filled into a form, not only its printed labels', async () => {
    const doc = await PDFDocument.create()
    const font = await doc.embedFont(StandardFonts.Helvetica)
    const page = doc.addPage([600, 400])
    page.drawText('Application form for new members of the club', {
      x: 50,
      y: 370,
      size: 12,
      font,
    })
    const form = doc.getForm()
    const at = (y: number, x = 50) => ({ x, y, width: 90, height: 16 })
    const text = (name: string, value: string, y: number) => {
      const field = form.createTextField(name)
      field.setText(value)
      field.addToPage(page, at(y))
      return field
    }
    text('Full name', 'Ada Lovelace', 330)
    text('Nickname', '', 310)
    text('Pin', '4711', 290).enablePassword()
    const hidden = text('internal', 'not on the page', 270)
    hidden.acroField
      .getWidgets()[0]
      ?.dict.set(PDFName.of('F'), doc.context.obj(2))
    const agree = form.createCheckBox('agree')
    agree.addToPage(page, at(250))
    agree.check()
    form.createCheckBox('newsletter').addToPage(page, at(230))
    const plan = form.createRadioGroup('plan')
    plan.addOptionToPage('basic', page, at(210))
    plan.addOptionToPage('pro', page, at(210, 150))
    plan.select('pro')
    const country = form.createDropdown('country')
    country.addOptions(['Canada', 'France'])
    country.select('France')
    country.addToPage(page, at(190))

    const result = await extractDocument(
      { bytes: await doc.save(), name: 'form.pdf' },
      { ocr: false },
    )
    expect(result.text).toBe(
      [
        'Application form for new members of the club',
        '',
        'Form fields:',
        'Full name: Ada Lovelace',
        'Pin: (password, not shown)',
        'agree: ticked',
        'plan: pro',
        'country: France',
      ].join('\n'),
    )
    expect(result.notes).toEqual([
      'This PDF is a form. Its filled-in values are listed under "Form fields"; 2 of 7 fields are empty or not ticked.',
    ])
  })
})
