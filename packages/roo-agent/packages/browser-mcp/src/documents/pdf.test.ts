import { describe, expect, it } from 'bun:test'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { parseInvoiceText } from './invoice'
import { layoutPdfItems, readPdfTextLayer } from './pdf'

const OPTIONS = { maxStampedScans: 0 }

/** A PDF with one Helvetica line and one line in a standard Japanese encoding. */
function pdfWithJapaneseLine(): Uint8Array {
  const content = [
    'BT /F1 12 Tf 72 720 Td (INVOICE 2026-118 Tanaka Trading) Tj ET',
    'BT /F2 12 Tf 72 700 Td <93FA967B8CEA> Tj ET',
  ].join('\n')
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type0 /BaseFont /HeiseiKakuGo-W5 /Encoding /90ms-RKSJ-H /DescendantFonts [7 0 R] >>',
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /HeiseiKakuGo-W5 /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 2 >> /FontDescriptor 8 0 R /DW 1000 >>',
    '<< /Type /FontDescriptor /FontName /HeiseiKakuGo-W5 /Flags 4 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>',
  ]
  let body = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((object, index) => {
    offsets.push(body.length)
    body += `${index + 1} 0 obj\n${object}\nendobj\n`
  })
  const xref = body.length
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) {
    body += `${String(offset).padStart(10, '0')} 00000 n \n`
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return new TextEncoder().encode(body)
}

describe('PDF text layer', () => {
  it('keeps the columns of a drawn invoice table as tabs', async () => {
    const doc = await PDFDocument.create()
    const font = await doc.embedFont(StandardFonts.Helvetica)
    const page = doc.addPage([600, 800])
    const columns = [40, 280, 360, 480]
    const rows = [
      ['Description', 'Qty', 'Unit Price', 'Amount'],
      ['Widget A', '2', '$10.00', '$20.00'],
      ['Widget B', '3', '$5.00', '$15.00'],
    ]
    rows.forEach((row, rowIndex) => {
      row.forEach((cell, columnIndex) => {
        page.drawText(cell, {
          x: columns[columnIndex] ?? 40,
          y: 700 - rowIndex * 20,
          size: 10,
          font,
        })
      })
    })
    page.drawText('Subtotal', { x: 40, y: 600, size: 10, font })
    page.drawText('$35.00', { x: 480, y: 600, size: 10, font })
    page.drawText('Total', { x: 40, y: 580, size: 10, font })
    page.drawText('$35.00', { x: 480, y: 580, size: 10, font })

    const layer = await readPdfTextLayer(await doc.save(), OPTIONS)
    const text = layer.pages[0] ?? ''
    expect(text).toContain('Widget A\t2\t$10.00\t$20.00')
    const invoice = parseInvoiceText(text)
    expect(invoice.lineItems).toEqual([
      { description: 'Widget A', quantity: 2, unitPrice: 10, amount: 20 },
      { description: 'Widget B', quantity: 3, unitPrice: 5, amount: 15 },
    ])
    expect(invoice.checks.lineItemsSumMatchesSubtotal).toBe(true)
  })

  it('keeps the values of flattened form fields apart', async () => {
    const doc = await PDFDocument.create()
    const font = await doc.embedFont(StandardFonts.Helvetica)
    const page = doc.addPage([600, 800])
    page.drawText('Order form', { x: 40, y: 760, size: 18, font })
    const form = doc.getForm()
    const fields = [
      ['Pots', '12', 700],
      ['Plants', '34', 670],
      ['Price per pot', '5.00', 640],
    ] as const
    for (const [name, value, y] of fields) {
      page.drawText(`${name}:`, { x: 40, y, size: 12, font })
      const field = form.createTextField(name)
      field.setText(value)
      field.addToPage(page, { x: 160, y: y - 5, width: 80, height: 20 })
    }
    form.flatten()

    const layer = await readPdfTextLayer(await doc.save(), OPTIONS)
    const text = layer.pages[0] ?? ''
    expect(text).not.toContain('12345.00')
    expect(text).toContain('Pots:')
    expect(text).toContain('12')
    expect(text).toContain('34')
    expect(text).toContain('5.00')
    const lines = text.split('\n')
    expect(lines.find((line) => line.includes('Pots:'))).toContain('12')
    expect(lines.find((line) => line.includes('Plants:'))).toContain('34')
    expect(lines.find((line) => line.includes('Price per pot:'))).toContain(
      '5.00',
    )
  })

  it('orders a right-to-left row from right to left', () => {
    const item = (str: string, x: number, dir: 'ltr' | 'rtl') => ({
      str,
      x,
      y: 700,
      width: 40,
      height: 12,
      fontSize: 12,
      fontFamily: '',
      dir,
      hasEOL: false,
    })
    const text = layoutPdfItems([
      item('עולם', 120, 'rtl'),
      item('שלום', 170, 'rtl'),
    ])
    expect(text).toBe('שלום עולם')
  })

  it('reads Japanese text in a standard Asian encoding beside Latin text', async () => {
    const layer = await readPdfTextLayer(pdfWithJapaneseLine(), OPTIONS)
    const text = layer.pages[0] ?? ''
    expect(text).toContain('INVOICE 2026-118 Tanaka Trading')
    expect(text).toContain('日本語')
  })

  it('explains that a password-protected PDF is locked', async () => {
    const locked = Buffer.from(LOCKED_PDF_BASE64, 'base64')
    await expect(readPdfTextLayer(locked, OPTIONS)).rejects.toThrow(
      'This PDF is locked and needs a password to open.',
    )
  })
})

/** One page of text saved with the user password "secret" and owner password "owner". */
const LOCKED_PDF_BASE64 = [
  'JVBERi0xLjcKJcTl8uXrp/Og0MTGCjEgMCBvYmoKPDwgL0NvdW50IDEgL0tpZHMgWyAyIDAgUiBd',
  'IC9UeXBlIC9QYWdlcyA+PgplbmRvYmoKMyAwIG9iago8PCAvUGFnZXMgMSAwIFIgL1R5cGUgL0Nh',
  'dGFsb2cgPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0NyZWF0aW9uRGF0ZSAoJ15L1queYIbT9qSWMPhc',
  'MDE1QI8pIC9DcmVhdG9yIDw5ZDliNzk5Njk5Y2M1MWQyZTFlYzk1YzMwNWE4M2MxMmQ1ZWI0MWVm',
  'NWEwMGJiZDFhMmI4OGQ5NjVjOGQ5ZDRmY2JhNTg3MDI3YjVhODk5ZmNkYWI2ZjlmMWQ3NDJmMDRh',
  'NDQ5OTNiZWRhOTE2MzRmNWY4NzZmMWU4NmEzMWY2MGEwYjMyYTQ2ODRmZDJlNTQ0ODJlZjU4OGZi',
  'ZjkzNDViMzk5NDYxZDdkMWRmNTRhZTFlNjM+Ci9Nb2REYXRlICgnXkvWq55ghtP2pJYw+FwwMTVA',
  'jykgL1Byb2R1Y2VyIDw5ZDliNzk5Njk5Y2M1MWQyZTFlYzk1YzMwNWE4M2MxMmQ1ZWI0MWVmNWEw',
  'MGJiZDFhMmI4OGQ5NjVjOGQ5ZDRmY2JhNTg3MDI3YjVhODk5ZmNkYWI2ZjlmMWQ3NDJmMDRhNDQ5',
  'OTNiZWRhOTE2MzRmNWY4NzZmMWU4NmEzMWY2MGEwYjMyYTQ2ODRmZDJlNTQ0ODJlZjU4OGZiZjkz',
  'NDViMzk5NDYxZDdkMWRmNTRhZTFlNjM+Cj4+CmVuZG9iago1IDAgb2JqCjw8IC9FbmNvZGluZyAv',
  'V2luQW5zaUVuY29kaW5nIC9CYXNlRm9udCAvSGVsdmV0aWNhIC9TdWJ0eXBlIC9UeXBlMSAvVHlw',
  'ZSAvRm9udAo+PgplbmRvYmoKMiAwIG9iago8PCAvQ29udGVudHMgWyA2IDAgUiBdIC9NZWRpYUJv',
  'eCBbIDAgMCAzMDAgMjAwIF0gL1Jlc291cmNlcyA8PCAvRXh0R1N0YXRlCjw8ID4+IC9YT2JqZWN0',
  'IDw8ID4+IC9Gb250IDw8IC9IZWx2ZXRpY2EtNzA5ODQ4MDc4OSA1IDAgUiA+PiA+PiAvQW5ub3Rz',
  'IFsKXSAvUGFyZW50IDEgMCBSIC9UeXBlIC9QYWdlID4+CmVuZG9iago2IDAgb2JqCjw8IC9MZW5n',
  'dGggMTA2IC9GaWx0ZXIgL0ZsYXRlRGVjb2RlID4+IApzdHJlYW0KBonzuSUT9+CszoklFdCd/JNN',
  'kYJwzM0ItP8fez56VxIdLJ4HFXQhkXhbYsOatYOpuoLso6JVGIuKTYnuIb3fSypJwAXDcyeAL2mi',
  'wsUupxvKYar73DHuLGZOFkfsvbUw/VCEsnAS6xGHdQplbmRzdHJlYW0KZW5kb2JqCjcgMCBvYmoK',
  'PDwgL1AgLTQgL1UgPGNhMzMyMzQ4YmNlNTI5OTEzOGY3M2FiNjhiYjY5ZjY3MDAwMDAwMDAwMDAw',
  'MDAwMDAwMDAwMDAwMDAwMDAwMDA+Ci9WIDIgL08gPDBkYjU4NTVmYzUzMjY1NjllNzY1OTA2Y2Fm',
  'NjRlNDQyOWE0YzIwZDZlOTk2ZmRlZjk2M2U5YjUwODBmOWUwODM+Ci9MZW5ndGggMTI4IC9SIDMg',
  'L0ZpbHRlciAvU3RhbmRhcmQgPj4KZW5kb2JqCnhyZWYKMCA4CjAwMDAwMDAwMDAgNjU1MzUgZiAK',
  'MDAwMDAwMDAyMiAwMDAwMCBuIAowMDAwMDAwNzAyIDAwMDAwIG4gCjAwMDAwMDAwODEgMDAwMDAg',
  'biAKMDAwMDAwMDEzMCAwMDAwMCBuIAowMDAwMDAwNjA1IDAwMDAwIG4gCjAwMDAwMDA4OTYgMDAw',
  'MDAgbiAKMDAwMDAwMTA3NSAwMDAwMCBuIAoKdHJhaWxlcgo8PCAvRW5jcnlwdCA3IDAgUiAvSW5m',
  'byA0IDAgUiAvSUQgWyA8N2FlMDI4NzkyYWMxNjU4NTdlM2Q4ZTM2MzAzZDRmZjI+IDw3YWUwMjg3',
  'OTJhYzE2NTg1N2UzZDhlMzYzMDNkNGZmMj4KXSAvUm9vdCAzIDAgUiAvU2l6ZSA4ID4+IApzdGFy',
  'dHhyZWYKMTI4MgolJUVPRgo=',
].join('')
