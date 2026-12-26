import { describe, expect, it } from 'bun:test'
import { parseAmount } from '../documents/invoice'
import { numberStyleOf, readNumber } from './fill-numbers'

const read = (text: string, labels = ['Amount']) => {
  const result = readNumber(text, { labels })
  return 'value' in result ? Number(result.value) : 'left'
}

/** How the same amount is written in different places. */
const AMOUNTS: ReadonlyArray<readonly [number, readonly string[]]> = [
  [0.75, ['0.75', '0,75', '.75', ',75']],
  [0.05, ['0.05', '0,05', '.05', ',05']],
  [0.5, ['0.5', '0,5', '.5', ',5', '.50', ',50']],
  [0.125, ['0.125', '0,125', '.125']],
  [7, ['7', '7.00', '7,00', '7.-', '7,-', '7,--', '7.–', '7,—']],
  [50, ['50', '50.00', '50,00', '50.-', '50,-', '50,–']],
  [95.5, ['95.50', '95,50', '95.5']],
  [1500, ['1500', '1,500.00', '1.500,00', "1'500.00", '1 500,00']],
  [1500, ['1.500', '1,500', '1.500,-', '1,500.-', "1'500.-", '1.500.-']],
  [1234.5, ['1234.50', '1,234.50', '1.234,50', "1'234.50", '1’234.50']],
  [1234.5, ['1234,50', '1 234,50', '1\u202f234,50', '1\u00a0234.50']],
  [95000, ['95000', '95.000,-', '95.000.-', '95.000,–', '95 000']],
  [1234567.89, ['1,234,567.89', '1.234.567,89', "1'234'567.89"]],
  [1234567, ['1,234,567', '1.234.567', '12,34,567', '1 234 567']],
]
const CURRENCIES = [
  ...['$', '€', '£', '₪', 'US$', 'R$', 'EUR', 'USD', 'CHF', 'HUF', 'kr'],
  ...['Rs.', 'Fr.', 'SEK', 'zł', '%'],
]
const MINUSES = ['-', '−', '–', '\u200e-', '\u200f\u2212']
const SPACES = ['', ' ']

interface Written {
  text: string
  value: number
  /** The number without its sign and currency. */
  digits: string
}

type Form = readonly [sign: string, text: string]

/** The ways to write one amount with its currency at one side. */
function formsOf(digits: string, currency: string, gap: string): Form[] {
  // "%50" is not written by anybody, and "kr.75" is seventy-five.
  const front =
    !['%', 'zł'].includes(currency) &&
    (gap !== '' || !/^[.,]/.test(digits) || currency !== 'kr')
  const back: Form[] = [
    ['', `${digits}${gap}${currency}`],
    ['(', `(${digits}${gap}${currency})`],
    ['(', `(${digits})${gap}${currency}`],
  ]
  const ahead: Form[] = [
    ['', `${currency}${gap}${digits}`],
    ['+', `+${currency}${gap}${digits}`],
    ['(', `(${currency}${gap}${digits})`],
    ['(', `${currency}${gap}(${digits})`],
  ]
  const signed = MINUSES.flatMap((minus) =>
    SPACES.flatMap((space): Form[] => [
      [minus, `${minus}${space}${digits}${gap}${currency}`],
      ...(front
        ? ([
            [minus, `${minus}${space}${currency}${gap}${digits}`],
            [minus, `${currency}${gap}${minus}${space}${digits}`],
          ] as const)
        : []),
    ]),
  )
  // "50.00-", "50.00- €" and "50.00 €-"; "7.--" is seven.
  const trailing: Form[] = /[-–—]$/.test(digits)
    ? []
    : [
        ['-', `${digits}-${currency && ` ${currency}`}`],
        ...(currency && currency !== '%'
          ? ([['-', `${digits}${gap}${currency}-`]] as const)
          : []),
      ]
  return [...back, ...(front ? ahead : []), ...signed, ...trailing]
}

function writtenAmounts(): Written[] {
  return AMOUNTS.flatMap(([size, texts]) =>
    texts.flatMap((digits) =>
      ['', ...CURRENCIES].flatMap((currency) =>
        (currency ? SPACES : ['']).flatMap((gap) =>
          formsOf(digits, currency, gap).map(([sign, text]) => ({
            text,
            value: sign === '' || sign === '+' ? size : -size,
            digits,
          })),
        ),
      ),
    ),
  )
}

describe('amounts with a sign and a currency', () => {
  it('are never read as another number, and only left when unclear', () => {
    const wrong: string[] = []
    const lost: string[] = []
    const left: string[] = []
    let count = 0
    for (const { text, value, digits } of writtenAmounts()) {
      count += 1
      const got = read(text)
      if (got === value) continue
      const row = `${text} -> ${got}, not ${value}`
      if (got !== 'left') wrong.push(row)
      // "1.500" can also be one and a half.
      else if (/^\d[.,]\d{3}$/.test(digits)) continue
      // "– 50" may be a dash in a list, "50-" the start of a range.
      else if (
        /–\s/.test(text) ||
        (/^[\d\s]+-\s?%?$/.test(text) && !/€/.test(text))
      )
        continue
      else if (parseAmount(text) === value) lost.push(row)
      else left.push(row)
    }
    expect(count).toBeGreaterThan(50_000)
    expect(wrong.slice(0, 20)).toEqual([])
    expect(lost.slice(0, 20)).toEqual([])
    expect(left.slice(0, 20)).toEqual([])
  })

  it('keep a sign and a decimal mark that stand beside a currency', () => {
    for (const [text, value] of [
      ['$.75', 0.75],
      ['$.05', 0.05],
      ['.5%', 0.5],
      [',75 €', 0.75],
      ['($.50)', -0.5],
      ['$-.75', -0.75],
      ['USD.75', 0.75],
      ['ca. 5', 5],
      ['No. 5', 5],
      ['No.5', 5],
      ['ca.5', 5],
      ['Rs.75', 75],
      ['Rs..75', 0.75],
      ['-TRY 50,00', -50],
      ['-R 1 234,50', -1234.5],
      ['Fr. 95.50', 95.5],
      ['Fr.95.50', 95.5],
      ['Rs.500', 500],
      ['CHF-50.00', -50],
      ["CHF-1'234.50", -1234.5],
      ['EUR-50', -50],
      ['USD-1,500.00', -1500],
      ['USD-1,500', -1500],
      ['Rs.-500', -500],
      ['kr-500', -500],
      ['kr\u00a0-500', -500],
      ['-50,00\u00a0€', -50],
      ['$- 50.00', -50],
      ['$ - 50.00', -50],
      ['\u200f-1,234.50 \u200f₪', -1234.5],
      ['50.00-', -50],
      ['$(50.00)', -50],
      ['–50 €', -50],
      ['Saldo -50', -50],
      ['1.500,-', 1500],
      ['95.000.-', 95000],
      ['$0.00', 0],
      ['$-0.00', 0],
    ] as const)
      expect([text, read(text)]).toEqual([text, value === 0 ? 0 : value])
  })

  it('do not take every dash for a minus', () => {
    for (const [text, value] of [
      ['30-day', 30],
      ['T-shirts 5', 5],
      ['Co-pay $50', 50],
      ['50.00 - paid', 50],
      ['Total.....50', 50],
    ] as const)
      expect([text, read(text)]).toEqual([text, value])
    for (const text of [
      '5-10',
      '5–10 €',
      '5.-10.',
      '03-04-2026',
      '2026-12-03',
      '555-1234',
      'INV-500',
      'RS-485',
      'FR-75001',
      'A-5',
      '+/-5',
      '--5',
      '50-',
      '50.00 -',
      '-50.00-',
      '– 50',
      '- about 50',
      'Room - 50',
      '(5 years)',
      '50.00 CR',
      '50.00-USD',
      '50 €–',
      '$,500',
      '.5.-',
      'EUR.5.-',
      'x.5',
      'INV,5',
      'INV-50.00',
      '12.50.-',
    ])
      expect([text, read(text)]).toEqual([text, 'left'])
    // The label says that it is no amount.
    expect(read('EUR-500', ['Reference number'])).toBe('left')
  })

  it('take a dash behind a salary, a price or a weight for no minus', () => {
    for (const label of [
      ...['Salary', 'Expected wage', 'Monthly income', 'Price', 'Rent', 'Age'],
      ...['Budget', 'Weight', 'Jahresgehalt', 'Stundenlohn', 'Kaltmiete'],
      ...['Kaufpreis', 'Alter', 'Gewicht', 'Precio', 'Sueldo', 'Loyer', 'Prix'],
    ]) {
      for (const text of ['$80,000-', '50.00-', '1.250,00- EUR', '50.00 €-'])
        expect([label, text, read(text, [label])]).toEqual([
          label,
          text,
          'left',
        ])
      expect([label, read('-50.00', [label])]).toEqual([label, -50])
      expect([label, read('850,- €', [label])]).toEqual([label, 850])
    }
    for (const label of ['Total', 'Amount', 'Balance', 'Credit', 'Percentage'])
      expect([label, read('1.250,00- EUR', [label])]).toEqual([label, -1250])
    expect(readNumber('$80,000-', { labels: ['Salary'] })).toEqual({
      error: expect.stringContaining('"$80,000-"'),
    })
  })

  it('read "18.900 €" as thousands where the label names a whole amount', () => {
    for (const [text, value] of [
      ['18.900 €', 18900],
      ['€12.500', 12500],
      ['EUR 125.000', 125000],
      ['₩18.900', 18900],
      ['12.500 kr', 12500],
      ['12.500 zł', 12500],
      ['-18.900 €', -18900],
      ['(18.900 €)', -18900],
      ['45.500 € per year', 45500],
      ['45.500 €/Jahr', 45500],
      ['45.500 € brutto', 45500],
    ] as const)
      expect([text, read(text, ['Balance'])]).toEqual([text, value])
    for (const label of [
      ...['Salary', 'Expected annual salary (EUR)', 'Wages', 'Net income'],
      ...[
        'Monthly rent',
        'Total',
        'Total amount',
        'Total price',
        'Budget 2027',
      ],
      ...['Jahresgehalt', 'Bruttojahresgehalt', 'Kaltmiete', 'Gesamtsumme'],
      ...['Salario bruto', 'Alquiler', 'Importe total', 'Presupuesto'],
      ...['Salaire annuel', 'Loyer', 'Montant total', 'Solde'],
    ])
      expect([label, read('12.500 €', [label])]).toEqual([label, 12500])
  })

  it('leave such an amount under every other label', () => {
    for (const label of [
      ...['Amount', 'Price', 'Deposit', 'Fee', 'Diesel', 'Share price', 'NAV'],
      ...['Betrag', 'Preis', 'Einzelpreis', 'Stundenlohn', 'Verrechnungssatz'],
      ...['Prezzo unitario', 'Stukprijs', 'Stykpris', 'Cena jednostkowa'],
      ...['Importe unitario', 'Tarifa', 'Montant unitaire', 'Preço unitário'],
      // An unknown word next to a known one.
      ...['Unit total', 'Total per unit', 'Total unitario', 'Budget price'],
      ...['Hourly wage', 'Income per share', 'Salary rate', 'Rent per m²'],
      ...['Total (KWD)', 'Total exchange rate', 'Total VAT'],
      // Exchange rates.
      ...['EUR/HUF', 'EUR to SEK', 'FX', 'Conversion', 'Exchange rate'],
      ...['Tipo de cambio', 'Taux de change', 'Kurz', 'Växelkurs'],
      ...['Total EUR/HUF', 'Total €/HUF', 'Balance EUR HUF'],
    ])
      for (const text of ['12.500 €', '392.500 HUF', '€12.500'])
        expect([label, text, read(text, [label])]).toEqual([
          label,
          text,
          'left',
        ])
    // One label of the two is not enough.
    expect(read('12.500 €', ['Total', 'Unit total'])).toBe('left')
    expect(read('12.500 €')).toBe('left')
  })

  it('leave an amount that may have three decimals under any label', () => {
    for (const text of [
      ...['€1.899', '1.500 kr', '12.500', '85,000', '2,400'],
      ...['12.500 €/l', '12.500 € / kWh', '€12.500 per litre', '12.500 €/kg'],
      ...['12.500 € pro Stück', '€12.500 per hour', '12.500 € je MWh'],
      // The point is the decimal mark of these, the comma that of the euro.
      ...['$12.500', '£12.500', 'USD 12.500', 'CHF 12.500', 'Rs. 12.500'],
      ...['12,500 €', '€ 12,500', '12,500 kr', '12,500 zł', '12,500 Kč'],
      ...['CHF 12,500', '125,000 €', '392,500 HUF'],
      ...['12.500 KWD', 'BHD 12.500', '12,500 TND', 'KD 12.500', '₿12.500'],
    ])
      for (const label of ['Total', 'Salary', 'Importo'])
        expect([label, text, read(text, [label])]).toEqual([
          label,
          text,
          'left',
        ])
    // The document and the box come first.
    const left = (hints: object, labels = ['Total']) =>
      'error' in readNumber('12.500 €', { labels, ...hints })
    expect(left({ source: 'point' })).toBe(true)
    expect(left({ max: 999 })).toBe(true)
    expect(left({ source: 'comma', placeholder: '100.00' })).toBe(false)
    // A total can be made of unit prices, a salary cannot.
    expect(left({ unclear: true })).toBe(true)
    expect(left({ unclear: true }, ['Salary'])).toBe(false)
  })

  it('read won, which have no decimals, with a comma', () => {
    for (const label of ['Price', 'Total', 'Price per litre'])
      for (const [text, value] of [
        ['₩18,900', 18900],
        ['₩1,899', 1899],
        ['KRW 1,500', 1500],
      ] as const)
        expect([label, text, read(text, [label])]).toEqual([label, text, value])
    for (const label of ['JPY/KRW', '1 JPY in KRW', 'Exchange rate', 'Kurs'])
      expect([label, read('9,125 KRW', [label])]).toEqual([label, 'left'])
    expect(readNumber('₩18,900', { source: 'comma' })).toHaveProperty('error')
    // They say nothing about the euros beside them.
    expect(numberStyleOf([{ key: 'Total', value: '₩18,900' }])).toBeUndefined()
  })

  it('show the number style of their document', () => {
    for (const [value, style] of [
      ['CHF-50.00', 'point'],
      ['$(50.00)', 'point'],
      ['$.75', 'point'],
      ['-,75 €', 'comma'],
      ['1.500,-', 'comma'],
      ['95.000.-', undefined],
      ['INV-50.00', undefined],
      ['Preis EUR 12,50', 'comma'],
    ] as const)
      expect([value, numberStyleOf([{ key: 'Fee', value }])]).toEqual([
        value,
        style,
      ])
  })
})
