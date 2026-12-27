import { describe, expect, it } from 'bun:test'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { parseInvoiceText } from './invoice'
import { layoutPdfItems, readPdfTextLayer } from './pdf'

const OPTIONS = { maxStampedScans: 0 }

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
})
