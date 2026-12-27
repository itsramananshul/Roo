import { describe, expect, it } from 'bun:test'
import { parseAmount, parseInvoiceText } from './invoice'

describe('parseAmount', () => {
  it('reads both decimal conventions and accounting negatives', () => {
    expect(parseAmount('1,234.56')).toBe(1234.56)
    expect(parseAmount('1.234,56')).toBe(1234.56)
    expect(parseAmount('1 234,56')).toBe(1234.56)
    expect(parseAmount('$99')).toBe(99)
    expect(parseAmount('-£120.00')).toBe(-120)
    expect(parseAmount('£-120.00')).toBe(-120)
    expect(parseAmount('-$50.00')).toBe(-50)
    expect(parseAmount('(12.00)')).toBe(-12)
    expect(parseAmount('EUR 1.000')).toBe(1000)
    expect(parseAmount('abc')).toBeUndefined()
  })
})

describe('parseInvoiceText', () => {
  it('extracts a US-style invoice with a tab-separated table (OCR layout)', () => {
    const text = [
      'ACME Supplies Ltd',
      '123 Market Street, Springfield',
      'INVOICE',
      'Invoice Number: INV-2026-0042',
      'Invoice Date: November 3, 2026',
      'Due Date: 2026-12-03',
      'Bill To: Globex Corporation',
      '',
      'Description\tQty\tUnit Price\tAmount',
      'Widget A\t2\t$10.00\t$20.00',
      'Consulting hours\t5\t$150.00\t$750.00',
      'Shipping\t1\t$15.50\t$15.50',
      '',
      'Subtotal\t$785.50',
      'Sales Tax (8%)\t$62.84',
      'Total Due\t$848.34',
    ].join('\n')

    const invoice = parseInvoiceText(text)

    expect(invoice.vendor).toBe('ACME Supplies Ltd')
    expect(invoice.invoiceNumber).toBe('INV-2026-0042')
    expect(invoice.issueDate).toEqual({
      raw: 'November 3, 2026',
      iso: '2026-11-03',
    })
    expect(invoice.dueDate).toEqual({ raw: '2026-12-03', iso: '2026-12-03' })
    // "$" alone is shared by many currencies, so no code is guessed.
    expect(invoice.currency).toEqual({ symbol: '$' })
    expect(invoice.subtotal).toBe(785.5)
    expect(invoice.tax).toBe(62.84)
    expect(invoice.taxRate).toBe(8)
    expect(invoice.total).toBe(848.34)
    expect(invoice.lineItems).toEqual([
      { description: 'Widget A', quantity: 2, unitPrice: 10, amount: 20 },
      {
        description: 'Consulting hours',
        quantity: 5,
        unitPrice: 150,
        amount: 750,
      },
      { description: 'Shipping', quantity: 1, unitPrice: 15.5, amount: 15.5 },
    ])
    expect(invoice.checks).toEqual({
      lineItemsSumMatchesSubtotal: true,
      subtotalPlusTaxMatchesTotal: true,
    })
    expect(invoice.missing).toEqual([])
  })

  it('extracts a European invoice with comma decimals and VAT', () => {
    const text = [
      'Rechnung / Invoice',
      'From: Müller Werkzeuge GmbH',
      'Invoice No. 2026/118',
      'Date: 15.10.2026',
      'Payment due: 14.11.2026',
      '',
      'Item                 Quantity    Price       Total',
      'Drill bits set       3           12,50       37,50',
      'Workbench            1           1.250,00    1.250,00',
      '',
      'Net amount                                    1.287,50 EUR',
      'VAT 19%                                       244,63 EUR',
      'Grand total                                   1.532,13 EUR',
    ].join('\n')

    const invoice = parseInvoiceText(text)

    expect(invoice.vendor).toBe('Müller Werkzeuge GmbH')
    expect(invoice.invoiceNumber).toBe('2026/118')
    expect(invoice.issueDate).toEqual({ raw: '15.10.2026', iso: '2026-10-15' })
    expect(invoice.dueDate).toEqual({ raw: '14.11.2026', iso: '2026-11-14' })
    expect(invoice.currency).toEqual({ code: 'EUR' })
    expect(invoice.subtotal).toBe(1287.5)
    expect(invoice.tax).toBe(244.63)
    expect(invoice.taxRate).toBe(19)
    expect(invoice.total).toBe(1532.13)
    expect(invoice.lineItems).toEqual([
      {
        description: 'Drill bits set',
        quantity: 3,
        unitPrice: 12.5,
        amount: 37.5,
      },
      { description: 'Workbench', quantity: 1, unitPrice: 1250, amount: 1250 },
    ])
    expect(invoice.checks.subtotalPlusTaxMatchesTotal).toBe(true)
    expect(invoice.checks.lineItemsSumMatchesSubtotal).toBe(true)
  })

  it('reads a spreadsheet invoice exported as CSV rows', () => {
    const text = [
      '--- Sheet: Invoice ---',
      'Northwind Traders LLC',
      'Invoice #,NW-7781',
      'Issue date,2026-09-01',
      'Description,Hours,Rate,Line Total',
      'Design review,4,120,480',
      'Implementation,10,95,950',
      'Subtotal,,,1430',
      'Tax,,,0',
      'Amount due,,,1430 USD',
    ].join('\n')

    const invoice = parseInvoiceText(text)

    expect(invoice.vendor).toBe('Northwind Traders LLC')
    expect(invoice.invoiceNumber).toBe('NW-7781')
    expect(invoice.issueDate?.iso).toBe('2026-09-01')
    expect(invoice.dueDate).toBeUndefined()
    expect(invoice.currency).toEqual({ code: 'USD' })
    expect(invoice.total).toBe(1430)
    expect(invoice.lineItems).toEqual([
      {
        description: 'Design review',
        quantity: 4,
        unitPrice: 120,
        amount: 480,
      },
      {
        description: 'Implementation',
        quantity: 10,
        unitPrice: 95,
        amount: 950,
      },
    ])
    expect(invoice.missing).toContain('dueDate')
  })

  it('reads amounts with Indian digit grouping', () => {
    const invoice = parseInvoiceText(
      [
        'Description\tQty\tRate\tAmount',
        'Server rack\t2\t₹1,23,456.00\t₹2,46,912.00',
        'Subtotal ₹2,46,912.00',
        'GST 18% ₹44,444.16',
        'Total\t₹ 2,91,356.16',
      ].join('\n'),
    )
    expect(invoice.lineItems).toEqual([
      {
        description: 'Server rack',
        quantity: 2,
        unitPrice: 123456,
        amount: 246912,
      },
    ])
    expect(invoice.subtotal).toBe(246912)
    expect(invoice.tax).toBe(44444.16)
    expect(invoice.total).toBe(291356.16)
    expect(parseInvoiceText('Total 1,18,000').total).toBe(118000)
    expect(parseInvoiceText('Total INR 12,34,56,789.50').total).toBe(
      123456789.5,
    )
  })

  it('does not join the cells of a CSV row into an Indian amount', () => {
    expect(parseInvoiceText('Total,2,10,500').total).toBe(500)
    expect(parseInvoiceText('Total,10,20,300').total).toBe(300)
  })

  it('reports the invoice total, not the remaining balance after payment', () => {
    const paid = parseInvoiceText(
      [
        'Subtotal\t$1,000.00',
        'Tax\t$80.00',
        'Total\t$1,080.00',
        'Amount paid\t$1,080.00',
        'Balance due\t$0.00',
      ].join('\n'),
    )
    expect(paid.subtotal).toBe(1000)
    expect(paid.tax).toBe(80)
    expect(paid.total).toBe(1080)
    expect(paid.checks.subtotalPlusTaxMatchesTotal).toBe(true)

    const deposit = parseInvoiceText(
      [
        'Subtotal\t$1,000.00',
        'Tax\t$80.00',
        'Total\t$1,080.00',
        'Deposit received\t$400.00',
        'Balance due\t$680.00',
      ].join('\n'),
    )
    expect(deposit.total).toBe(1080)
    expect(deposit.checks.subtotalPlusTaxMatchesTotal).toBe(true)
  })

  it('keeps the minus sign before a currency symbol', () => {
    const credit = parseInvoiceText(
      [
        'Description\tQty\tUnit Price\tAmount',
        'Refund\t1\t-$50.00\t-$50.00',
        'Subtotal\t-$50.00',
        'Tax\t-$5.00',
        'Total\t-$55.00',
      ].join('\n'),
    )
    expect(credit.subtotal).toBe(-50)
    expect(credit.tax).toBe(-5)
    expect(credit.total).toBe(-55)
    expect(credit.lineItems).toEqual([
      { description: 'Refund', quantity: 1, unitPrice: -50, amount: -50 },
    ])
    expect(credit.checks.lineItemsSumMatchesSubtotal).toBe(true)
    expect(credit.checks.subtotalPlusTaxMatchesTotal).toBe(true)
    const discount = parseInvoiceText('Discount\t1\t-$100.00\t-$100.00')
    expect(discount.lineItems[0]?.amount).toBe(-100)
  })

  it('leaves unknown fields absent instead of guessing', () => {
    const invoice = parseInvoiceText(
      'Thanks for your order!\nWe will ship it soon.',
    )
    expect(invoice.invoiceNumber).toBeUndefined()
    expect(invoice.total).toBeUndefined()
    expect(invoice.currency).toBeUndefined()
    expect(invoice.lineItems).toEqual([])
    expect(invoice.missing).toEqual(
      expect.arrayContaining(['invoiceNumber', 'total', 'lineItems']),
    )
  })

  it('keeps an ambiguous numeric date raw without an ISO guess', () => {
    const invoice = parseInvoiceText('Invoice #A-1\nInvoice date: 03/04/2026')
    expect(invoice.issueDate).toEqual({ raw: '03/04/2026' })
  })
})

describe('line items that begin like summary labels', () => {
  it('keeps rows for Notebooks, Taxi and Tax preparation in a headed table', () => {
    const invoice = parseInvoiceText(
      [
        'Description\tQty\tUnit Price\tAmount',
        'Pens\t1\t$10.00\t$10.00',
        'Notebooks A5\t2\t$5.00\t$10.00',
        'Taxi to airport\t1\t$30.00\t$30.00',
        'Tax preparation\t2\t$50.00\t$100.00',
        'Stapler\t1\t$8.00\t$8.00',
        'Subtotal\t$158.00',
      ].join('\n'),
    )
    expect(invoice.lineItems.map((item) => item.description)).toEqual([
      'Pens',
      'Notebooks A5',
      'Taxi to airport',
      'Tax preparation',
      'Stapler',
    ])
  })

  it('keeps a first row named Notebook and Payment gateway setup', () => {
    const invoice = parseInvoiceText(
      [
        'Description\tQty\tUnit Price\tAmount',
        'Notebook\t1\t$3.00\t$3.00',
        'Payment gateway setup\t1\t$25.00\t$25.00',
        'Total\t$28.00',
      ].join('\n'),
    )
    expect(invoice.lineItems.map((item) => item.description)).toEqual([
      'Notebook',
      'Payment gateway setup',
    ])
  })

  it('keeps them in a table without a header too', () => {
    const invoice = parseInvoiceText(
      [
        'Pens\t1\t$10.00\t$10.00',
        'Notebooks A5\t2\t$5.00\t$10.00',
        'Payment gateway setup\t1\t$25.00\t$25.00',
        'Total\t$45.00',
      ].join('\n'),
    )
    expect(invoice.lineItems.map((item) => item.description)).toEqual([
      'Pens',
      'Notebooks A5',
      'Payment gateway setup',
    ])
  })
})

describe('invoice details in column headings', () => {
  it('reads the date under its own heading with tabs', () => {
    const invoice = parseInvoiceText(
      [
        'Invoice Number\tInvoice Date\tDue Date',
        'INV-7\t2026-11-03\t2026-12-03',
        'Total\t$100.00',
      ].join('\n'),
    )
    expect(invoice.invoiceNumber).toBe('INV-7')
    expect(invoice.issueDate).toEqual({
      raw: '2026-11-03',
      iso: '2026-11-03',
    })
    expect(invoice.dueDate).toEqual({ raw: '2026-12-03', iso: '2026-12-03' })
  })

  it('reads the date under its own heading with single spaces', () => {
    const invoice = parseInvoiceText(
      [
        'Invoice Number Invoice Date Due Date',
        'INV-7 2026-11-03 2026-12-03',
        'Total $100.00',
      ].join('\n'),
    )
    expect(invoice.invoiceNumber).toBe('INV-7')
    expect(invoice.issueDate?.iso).toBe('2026-11-03')
    expect(invoice.dueDate?.iso).toBe('2026-12-03')
  })
})

describe('tax lines and tax numbers', () => {
  it('does not read the invoice number after TAX INVOICE as tax', () => {
    const invoice = parseInvoiceText(
      ['TAX INVOICE', 'Invoice Number: 88', 'Total\t$500.00'].join('\n'),
    )
    expect(invoice.total).toBe(500)
    expect(invoice.tax).toBeUndefined()
    expect(invoice.taxRate).toBeUndefined()
  })

  it('ignores a company VAT number in the footer', () => {
    const invoice = parseInvoiceText(
      ['VAT 20%\t£20.00', 'Total\t£120.00', 'Company VAT: 123 4567 89'].join(
        '\n',
      ),
    )
    expect(invoice.tax).toBe(20)
    expect(invoice.taxRate).toBe(20)
  })

  it('ignores a federal tax number in the footer', () => {
    const invoice = parseInvoiceText(
      ['Tax\t$80.00', 'Total\t$180.00', 'Federal Tax: 12-3456789'].join('\n'),
    )
    expect(invoice.tax).toBe(80)
    expect(invoice.taxRate).toBeUndefined()
  })
})

describe('currency codes in item descriptions', () => {
  it('does not read PHP in a description over dollar amounts', () => {
    const invoice = parseInvoiceText('PHP development\t10\t$50.00\t$500.00')
    expect(invoice.currency).toEqual({ symbol: '$' })
  })

  it('does not read CAD in a description over euro amounts', () => {
    const invoice = parseInvoiceText('CAD drawings\t10\t€50.00\t€500.00')
    expect(invoice.currency).toEqual({ code: 'EUR', symbol: '€' })
  })

  it('still reads a code next to an amount or a currency label', () => {
    expect(parseInvoiceText('Total 1430 USD').currency).toEqual({
      code: 'USD',
    })
    expect(parseInvoiceText('Currency: CAD\nTotal 50.00').currency).toEqual({
      code: 'CAD',
    })
    expect(parseInvoiceText('Total (USD)\nAmount 50.00').currency).toEqual({
      code: 'USD',
    })
  })

  it('ignores version numbers and the next cell beside a code', () => {
    const invoice = parseInvoiceText('PHP 8 development\t10\t$50.00\t$500.00')
    expect(invoice.currency).toEqual({ symbol: '$' })
  })
})

describe('details in heading rows, tax labels and summary rows', () => {
  it('reads an Invoice # label with the number on the next line', () => {
    expect(
      parseInvoiceText('Invoice #\nINV-7\nTotal $100.00').invoiceNumber,
    ).toBe('INV-7')
  })

  it('does not take the date of the first column as the invoice number', () => {
    const invoice = parseInvoiceText(
      [
        'Invoice Date Invoice Number Due Date',
        '2026-11-03 INV-7 2026-12-03',
        'Total $100.00',
      ].join('\n'),
    )
    expect(invoice.invoiceNumber).toBeUndefined()
  })

  it('reads dates by heading column when another column holds a date', () => {
    const invoice = parseInvoiceText(
      [
        'Period\tInvoice Date\tDue Date',
        '2026-10-01\t2026-11-03\t2026-12-03',
        'Total\t$100.00',
      ].join('\n'),
    )
    expect(invoice.issueDate?.iso).toBe('2026-11-03')
    expect(invoice.dueDate?.iso).toBe('2026-12-03')
  })

  it('rejects a tax number at the start of a line or with a country prefix', () => {
    const start = parseInvoiceText(
      ['VAT 20%\t£20.00', 'Total\t£120.00', 'VAT: 123 4567 89'].join('\n'),
    )
    expect(start.tax).toBe(20)
    const prefixed = parseInvoiceText(
      ['VAT 20%\t£20.00', 'Total\t£120.00', 'Company VAT: GB 123 4567 89'].join(
        '\n',
      ),
    )
    expect(prefixed.tax).toBe(20)
  })

  it('keeps a tax amount that is a plain number', () => {
    const invoice = parseInvoiceText(
      ['Subtotal\t$100.00', 'Plus VAT: 12345'].join('\n'),
    )
    expect(invoice.tax).toBe(12345)
  })

  it('stops line items at plural summary rows', () => {
    const invoice = parseInvoiceText(
      [
        'Description\tQty\tUnit Price\tAmount',
        'Pens\t1\t$10.00\t$10.00',
        'Totals\t$10.00',
      ].join('\n'),
    )
    expect(invoice.lineItems.map((item) => item.description)).toEqual(['Pens'])
  })

  it('does not take a line total header for the invoice total after a payment', () => {
    const invoice = parseInvoiceText(
      [
        'Description,Hours,Rate,Line Total',
        'Design review,4,120,480',
        'Implementation,10,95,950',
        'Subtotal,,,1430',
        'Tax,,,0',
        'Amount paid,,,0',
        'Amount due,,,1430',
      ].join('\n'),
    )
    expect(invoice.total).toBe(1430)
  })
})
