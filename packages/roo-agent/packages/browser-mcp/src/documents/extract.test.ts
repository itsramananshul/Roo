import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { extractDocument, UnsupportedDocumentError } from './extract'
import { readImageDimensions } from './image'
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

  it('shows no wrong letters for old Mac files', () => {
    const mac = (text: string) => decodeText(Buffer.from(text, 'latin1'))
    // café, über Grün, garçon, voilà, más, spät in Mac OS Roman
    expect(mac('caf\x8e')).toBe('caf\ufffd')
    expect(mac('\x9fber Gr\x9fn')).toBe('\ufffdber Gr\ufffdn')
    expect(mac('gar\x8don')).toBe('gar\ufffdon')
    expect(mac('voil\x88')).toBe('voil\ufffd')
    expect(mac('m\x87s')).toBe('m\ufffds')
    expect(mac('sp\x8at')).toBe('sp\ufffdt')
    // schön, with the line ends only those files have
    expect(mac('sch\x9an\rneu')).toBe('sch\ufffdn\rneu')
  })

  it('still reads the Windows letters and signs those files share bytes with', () => {
    const text = 'Škoda Žižka ŒUVRE cœur Ÿ don’t “a” – 5‰ ƒ(x) note‡ Roo™ …\r\n'
    const bytes: Record<string, number> = {
      Š: 0x8a,
      Ž: 0x8e,
      ž: 0x9e,
      Œ: 0x8c,
      œ: 0x9c,
      Ÿ: 0x9f,
      '’': 0x92,
      '“': 0x93,
      '”': 0x94,
      '–': 0x96,
      '‰': 0x89,
      ƒ: 0x83,
      '‡': 0x87,
      '™': 0x99,
      '…': 0x85,
    }
    const ansi = Buffer.from(
      [...text].map((char) => bytes[char] ?? char.charCodeAt(0)),
    )
    expect(decodeText(ansi)).toBe(text)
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
