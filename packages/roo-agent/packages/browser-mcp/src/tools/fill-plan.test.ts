import { describe, expect, it } from 'bun:test'
import { parseHTML } from 'linkedom'
import { isSensitiveLabel, normalizeLabel } from './fill-concepts'
import { FIND_OPTION_SOURCE, readFormInPage } from './fill-form-page'
import {
  buildFillPlan,
  compareReadBack,
  type FormField,
  factsFromData,
  factsFromText,
  fieldConcept,
  splitPersonName,
} from './fill-plan'
import { adaptTextValue, matchOption } from './fill-values'

/** A visible, empty text field; tests override what matters to them. */
function field(overrides: Partial<FormField>): FormField {
  return {
    id: 'f1',
    kind: 'text',
    inputType: 'text',
    label: '',
    name: '',
    htmlId: '',
    placeholder: '',
    autocomplete: '',
    required: false,
    visible: true,
    disabled: false,
    readOnly: false,
    value: '',
    section: '',
    frame: 'main',
    ...overrides,
  }
}

const choices = (...labels: string[]) =>
  labels.map((label) => ({ value: label, label }))

/** Label of the option picked for `raw`, or undefined. */
const picked = (raw: string, ...labels: string[]) =>
  matchOption(raw, choices(...labels), undefined)?.option.label

describe('long texts', () => {
  const letter = 'Dear team,\r\n\r\nI am keen.\r\n\r\nAda'
  const box = field({ kind: 'textarea', inputType: 'textarea' })

  it('keeps the paragraphs in a text area, one line elsewhere', () => {
    expect(adaptTextValue(letter, 'message', box).value).toBe(
      'Dear team,\n\nI am keen.\n\nAda',
    )
    expect(adaptTextValue(letter, 'message', field({})).value).toBe(
      'Dear team, I am keen. Ada',
    )
  })

  it('reads a long text back as right, and a cut one as wrong', () => {
    const long = 'word '.repeat(600).trim()
    const readBack = (held: string) => {
      const { document } = parseHTML(
        '<body><label for="m">Message</label><textarea id="m"></textarea></body>',
      )
      const read = new Function(
        'document',
        `return (${readFormInPage.toString()})({ maxFields: 9 })`,
      )
      const area = document.querySelector('textarea') as HTMLTextAreaElement
      const [empty] = read(document).fields
      const plan = buildFillPlan(
        [{ ...empty, id: 'f1' }],
        factsFromData({ message: long }),
      )
      area.value = held
      const [after] = read(document).fields
      return compareReadBack(plan.entries, [{ ...after, id: 'f1' }])[0].status
    }
    expect(readBack(long)).toBe('ok')
    expect(readBack(long.slice(0, 2500))).toBe('mismatch')
  })
})

describe('choosing an option', () => {
  /** Clicked in a dropdown that lists its options once opened. */
  const clicked = (text: string, ...labels: string[]) => {
    const { document } = parseHTML(
      `<button id="b"></button>${labels.map((label) => `<div role="option">${label.replace('<', '&lt;')}</div>`).join('')}`,
    )
    // The source the page runs, without this module around it.
    const find = new Function(`return (${FIND_OPTION_SOURCE})`)()
    return find.call(document.querySelector('#b'), text)?.textContent
  }
  /** Status of a custom dropdown asked for `wanted` that now shows `shown`. */
  const readBack = (wanted: string, shown: string) => {
    const box = field({ kind: 'custom-select', label: 'Choice' })
    const plan = buildFillPlan([box], factsFromData({ choice: wanted }))
    return compareReadBack(plan.entries, [{ ...box, value: shown }])[0].status
  }

  it('takes the option with the same sign', () => {
    expect(picked('AB+', 'AB-', 'AB+')).toBe('AB+')
    expect(picked('AB−', 'AB+', 'AB-')).toBe('AB-')
    expect(picked('C++', 'C', 'C#', 'C++')).toBe('C++')
    expect(picked('<5', '>5', '<5')).toBe('<5')
    expect(picked('$100', '€100', '$100')).toBe('$100')
    expect(picked('東京', '大阪', '東京')).toBe('東京')
    expect(picked('Phd', 'Master', 'Ph.D.', 'PhD')).toBe('PhD')
  })

  it('takes none when only another sign is offered', () => {
    for (const [raw, ...labels] of [
      ['AB+', 'AB-', 'A+'],
      ['C', 'C++', 'Java'],
      ['C', 'C#', 'Java'],
      ['B', 'B+', 'A+'],
      ['A', 'A-', 'B-'],
      ['A', 'A*', 'B'],
      ['$100', '€100', '€200'],
    ]) {
      expect([raw, picked(raw, ...labels)]).toEqual([raw, undefined])
      expect([raw, clicked(raw, ...labels)]).toEqual([raw, undefined])
      expect([raw, readBack(raw, labels[0])]).toEqual([raw, 'mismatch'])
    }
  })

  it('takes 10 for 10, not a number that starts the same', () => {
    for (const [raw, ...labels] of [
      ['10', '100', '200'],
      ['10', '100 people', '1'],
      ['10', '10,000 people', '5'],
      ['10', '10-20 people', '30-40 people'],
      ['10', '10 to 20', '30 to 40'],
      ['10', '10万人', '5人'],
      ['15', '1', '2', '3'],
      ['1', '1.5 years', '2.5 years'],
      ['1', '1,000 people', '5'],
    ]) {
      expect([raw, picked(raw, ...labels)]).toEqual([raw, undefined])
      expect([raw, clicked(raw, ...labels)]).toEqual([raw, undefined])
      expect([raw, readBack(raw, labels[0])]).toEqual([raw, 'mismatch'])
    }
    for (const labels of [
      ['100 people', '10 people'],
      ['5+ people', '10+ people'],
      ['100人', '10人'],
    ]) {
      expect(picked('10', ...labels)).toBe(labels[1])
      expect(clicked('10', ...labels)).toBe(labels[1])
      expect(readBack('10', labels[1])).toBe('ok')
      expect(readBack('10', labels[0])).toBe('mismatch')
    }
    expect(readBack('10', 'Team size: 10 people')).toBe('ok')
    expect(readBack('10', 'Team size: 5-10 people')).toBe('mismatch')
  })

  it('takes a longer text only when it starts with the whole words', () => {
    expect(picked('Bachelor', "Bachelor's degree", 'Master')).toBe(
      "Bachelor's degree",
    )
    expect(clicked('New York', 'New York City', 'Newark')).toBe('New York City')
    expect(picked('Java', 'JavaScript', 'Go')).toBeUndefined()
    expect(picked('C', 'Objective C', 'Java')).toBeUndefined()
    expect(clicked('A', 'A positive', 'A negative')).toBeUndefined()
    const country = (raw: string, ...labels: string[]) =>
      matchOption(raw, choices(...labels), 'country')?.option.label
    expect(country('Niger', 'Nigeria', 'Kenya')).toBeUndefined()
    expect(country('Guinea', 'Equatorial Guinea', 'Kenya')).toBeUndefined()
    expect(country('Germany', 'Germany (DE)', 'Kenya')).toBe('Germany (DE)')
  })

  it('goes by the label when the values only count the options', () => {
    const list = ['1', '2', '3'].map((label, index) => ({
      value: String(index),
      label: `${label} people`,
    }))
    expect(matchOption('2', list, undefined)?.option.label).toBe('2 people')
    expect(matchOption('0', list, undefined)).toBeUndefined()
  })

  it('ticks the box with the same sign and reads a native select back', () => {
    const box = (label: string) =>
      field({ kind: 'checkbox', label, group: 'Skills', name: 'Skills' })
    const ticked = (label: string) =>
      buildFillPlan([box(label)], factsFromData({ skills: 'C++, Go' }))
        .entries[0].action
    expect(['C++', 'C', 'Go'].map(ticked)).toEqual([
      'check',
      'uncheck',
      'check',
    ])
    const blood = field({
      kind: 'select',
      label: 'Blood type',
      options: [
        { value: '1', label: 'AB-' },
        { value: '2', label: 'AB+' },
      ],
    })
    const plan = buildFillPlan([blood], factsFromData({ 'blood type': 'AB+' }))
    const status = (value: string) =>
      compareReadBack(plan.entries, [{ ...blood, value }])[0].status
    expect(status('2')).toBe('ok')
    expect(status('1')).toBe('mismatch')
  })
})

describe('number boxes', () => {
  const box = field({ inputType: 'number', label: 'Amount' })
  const written = (raw: string, overrides: Partial<FormField> = {}) =>
    adaptTextValue(raw, undefined, { ...box, ...overrides })

  it('get the number that was given', () => {
    for (const [raw, value] of [
      ['0.125', '0.125'],
      ['0,125', '0.125'],
      ['2,5', '2.5'],
      ['3.9', '3.9'],
      ['1.000,50', '1000.5'],
      ['1,000.50', '1000.5'],
      ['€1.234,50', '1234.5'],
      ['1 234,5', '1234.5'],
      ["1'234.50", '1234.5'],
      ['1.234.567', '1234567'],
      ['1,00,000', '100000'],
      ['$45,000', '45000'],
      ['USD 45,000', '45000'],
      ['5 years', '5'],
      ['-5', '-5'],
      ['-1.5 °C', '-1.5'],
      ['(500)', '-500'],
      ['$-1,500', '-1500'],
      ['€ -12,50', '-12.5'],
      ['02139', '02139'],
      ['12345678901234567890', '12345678901234567890'],
      ['1234 5678 9012', '123456789012'],
    ]) {
      expect([raw, written(raw).value, written(raw).error]).toEqual([
        raw,
        value,
        undefined,
      ])
    }
    expect(adaptTextValue('555-123-4567', 'tel', box).value).toBe('5551234567')
  })

  it('are left when the text holds no single clear number', () => {
    for (const raw of [
      '45.000',
      '3.875',
      '3,875',
      '3.875%',
      '$3.875',
      '3.875 GPA',
      '3.9/4.0',
      '10 to 15',
      '10-15',
      '5 ft 10',
      '03/04/1990',
      '03.04.1990',
      '1990-04-03',
      'SW1A 1AA',
      'INV2041',
      '45k',
      '1.5 million',
      '<5',
      'none',
    ]) {
      expect([raw, typeof written(raw).error]).toEqual([raw, 'string'])
    }
    expect(written('45.000').error).toContain('45 or 45000')
  })

  it('take an unclear number when the box or the source shows how to read it', () => {
    expect(written('45.000', { min: 1000 }).value).toBe('45000')
    expect(written('45.000', { placeholder: 'e.g. 60000' }).value).toBe('45000')
    const filled = (data: Record<string, unknown>, value?: string) =>
      buildFillPlan([box], factsFromData(data), {
        ...(value && { overrides: [{ field: 'Amount', value }] }),
      }).entries[0].value
    expect(filled({ amount: '45.000' })).toBeUndefined()
    expect(filled({ amount: '45.000', grade: '2,5' })).toBe('45000')
    expect(filled({ amount: '45.000', a: '2,5', b: '2.5' })).toBeUndefined()
    expect(filled({ amount: 3.875 })).toBe('3.875')
    const gpa = { ...box, label: 'GPA' }
    for (const shape of [{ max: 4 }, { placeholder: '3.5' }]) {
      expect(
        buildFillPlan([{ ...gpa, ...shape }], factsFromData({ gpa: '3.875' }))
          .entries[0].value,
      ).toBe('3.875')
    }
    expect(filled({ amount: 'x' }, '3.875')).toBe('3.875')
  })

  it('take only clear amounts and measures as a sign of the number style', () => {
    const salary = (
      data: Record<string, unknown>,
      overrides: Partial<FormField> = {},
    ) =>
      buildFillPlan(
        [field({ inputType: 'number', label: 'Salary', ...overrides })],
        factsFromData(data),
      ).entries[0].value
    for (const data of [
      { phone: '0171.1234567', salary: '45.000' },
      { 'start time': '9.30 Uhr', salary: '45.000' },
      { gpa: '3.9', salary: '45.000' },
      { gpa: '3.9', salary: '45.500' },
      { 'total score': '3.9', salary: '45.500' },
      { room: '2.14', salary: '45.000' },
      { version: '1.5', salary: '45.000' },
      { opening: 'Fr 9.30 Uhr', salary: '45.500' },
      { 'total hours': '7.5', salary: '45.500' },
      { date: '03.04', salary: '45.000' },
      { a: '2.5', salary: '45.500' },
      // A height says little about how the salary was written.
      { height: '1.75 m', salary: '45.500' },
      { height: '1.75', salary: '45.500 €' },
      { price: '$19.99', salary: '45.500 €' },
      { price: '$19.99', salary: '45.000' },
      // Dates show no style, whatever their label says about money.
      { 'payment due': '03.04.', salary: '45.500' },
      { 'payment due': 'Fr 15.03.', salary: '45,500' },
      { 'salary paid on': '15.03', salary: '45,500' },
      { 'rent paid until': '03.2026', salary: '45,500' },
      // An amount with two decimals speaks against three in another one.
      { 'hourly rate': '25.50', salary: '45.500' },
      { 'hourly rate': '25.50 €', salary: '45.500' },
      { 'monthly fee': '9.99', salary: '45.500' },
      { 'monthly rent': '950.00', salary: '45.500' },
      { fee: '$1,200.50', salary: '45.500' },
      { 'salary grade': '3.9', price: '$19.99', salary: '45.500' },
    ]) {
      expect([data, salary(data)]).toEqual([data, undefined])
    }
    for (const data of [
      { weight: '72,5 kg', salary: '45.000' },
      { height: '1,75', salary: '45.000 €' },
      { gpa: '3.9', salary: '45.000 €' },
      { bonus: '1.200,50 €', salary: '45.000' },
      { 'hourly rate': '€ 12,50', gpa: '3.9', salary: '45.000 €' },
      { height: '1,75 m', salary: '$45,000' },
      { height: '1.75 m', salary: '45,000' },
    ]) {
      expect([data, salary(data)]).toEqual([data, '45000'])
    }
    // The box and the other amounts disagree.
    expect(
      salary({ fee: '$19.99', salary: '45.500' }, { min: 1000 }),
    ).toBeUndefined()
    expect(salary({ weight: '72.5 kg', gpa: '3.875' }, { label: 'GPA' })).toBe(
      '3.875',
    )
    // Three decimals are usual for these.
    const fee = { fee: '$19.99' }
    for (const [label, value] of [
      ['Price per litre', '1.359'],
      ['Diesel', '1.359 €/l'],
      ['Interest rate', '3.875'],
      ['Growth', '3.875%'],
    ]) {
      expect([label, salary({ ...fee, [label]: value }, { label })]).toEqual([
        label,
        String(Number.parseFloat(value)),
      ])
    }
    expect(
      salary({ ...fee, quantity: '1.500' }, { label: 'Quantity' }),
    ).toBeUndefined()
  })

  it('take the style of an invoice from its total as it was written', () => {
    const read = (line: string, total: string) => {
      const text = `Muster GmbH\nInvoice\nInvoice number: 2026-12\nInvoice date: 03.12.2026\n${line}\n${total}`
      return buildFillPlan(
        [field({ inputType: 'number', label: line.split(':')[0] })],
        factsFromText(text),
      ).entries[0].value
    }
    for (const [line, total, value] of [
      ['Quantity: 1.500', 'Total 1.234,50 €', '1500'],
      ['Quantity: 1.500 Stück', 'Total 1.234,50 €', '1500'],
      ['Consumption: 3.450 kWh', 'Total 1.234,50 €', '3450'],
      ['Meter reading: 13.450', 'Total 1.234,50 €', '13450'],
      ['Net amount: 1.037', 'Total 1.234,50 €', '1037'],
      ['Subtotal: 12.500\nVAT: 2.375', 'Total 14.875,50 €', '12500'],
      ['Budget: 45.500', 'Total 1.234,50 €', '45500'],
      ['Budget: 45.500', 'Total: 1.234,50 €', '45500'],
      ['Budget: 45.500', 'Total 1 234,50 €', '45500'],
      ['Budget: 45.500', 'Total 950 / 950,00 €', '45500'],
      ['Budget: 45,500', 'Total $1,234.50', '45500'],
      ['Quantity: 1.500', 'Total 950.00', undefined],
      ['Budget: 45.500', 'Total 1.234', undefined],
    ] as const) {
      expect([line, total, read(line, total)]).toEqual([line, total, value])
    }
  })

  it('go by the style of the document before the example of the box', () => {
    const text =
      'Muster GmbH\nInvoice\nInvoice number: 7\nQuantity: 2.500\nBudget: 45.500 €\nNet: 10.504,20 €\nVAT: 1.995,80 €\nTotal amount: 12.500 €'
    const number = (overrides: Partial<FormField>) =>
      field({ inputType: 'number', ...overrides })
    const { entries } = buildFillPlan(
      [
        number({ id: 'f1', label: 'Total amount', placeholder: '100.00' }),
        number({ id: 'f2', label: 'Quantity', placeholder: '1' }),
        number({ id: 'f3', label: 'Budget', max: 999 }),
      ],
      factsFromText(text),
    )
    expect(entries.map((entry) => entry.value)).toEqual([
      '12500',
      '2500',
      undefined,
    ])
    expect(entries[2].action).toBe('skip')
    expect(entries[2].reason).toContain('45.5 or 45500')

    for (const placeholder of ['1', '10', '100', '100.00', 'e.g. 100']) {
      for (const [label, value] of [
        ['Salary', '45.500 €'],
        ['Meter reading', '13.450'],
      ]) {
        const plan = buildFillPlan(
          [number({ label, placeholder })],
          factsFromText(`${label}: ${value}\nTotal: 1.234,50 €`),
        )
        expect([label, placeholder, plan.entries[0].value]).toEqual([
          label,
          placeholder,
          value.replace(/\D/g, ''),
        ])
      }
    }
  })

  it('are left for unit prices and rates in short documents', () => {
    const read = (labels: string[], text: string) =>
      buildFillPlan(
        labels.map((label, index) =>
          field({ id: `f${index + 1}`, label, inputType: 'number' }),
        ),
        factsFromText(text),
      ).entries.map((entry) => entry.value)
    for (const [labels, text, values] of [
      [
        ['Prezzo unitario', 'Importo'],
        'Prezzo unitario: 12,500 €\nQuantità: 10\nImporto: 125,000 €',
        [undefined, undefined],
      ],
      [
        ['Stukprijs', 'Tarifa', 'Cena jednostkowa'],
        'Stukprijs: 12,500 €\nTarifa: 12,500 €\nCena jednostkowa: 12,500 zł',
        [undefined, undefined, undefined],
      ],
      [
        ['EUR/HUF', 'FX', 'Conversion', 'Tipo de cambio'],
        'EUR/HUF: 392.500 HUF\nFX: 392.500 HUF\nConversion: 392.500 HUF\nTipo de cambio: 392.500 HUF',
        [undefined, undefined, undefined, undefined],
      ],
      // Three decimals in the price, so perhaps in the total as well.
      [
        ['Unit price', 'Total'],
        'Unit price: €12.500\nQuantity: 10\nTotal: €125.000',
        [undefined, undefined],
      ],
      [['Total'], 'Screws M6 10 x €12.500\nTotal: €125.000', [undefined]],
      [['Total'], '€12.500\nTotal: €125.000', [undefined]],
      [['Salary'], 'Diesel 1,899 €\nSalary: 45.000 €', ['45000']],
      [
        ['Kaltmiete', 'Summe'],
        'Kaltmiete: 12.500 €\nSumme: 18.900 €',
        ['12500', '18900'],
      ],
    ] as const)
      expect([text, read([...labels], text)]).toEqual([text, [...values]])
  })

  it('are left when only a small example or limit speaks for decimals', () => {
    for (const [label, value] of [
      ['Betrag', '12.500 €'],
      ['Quantity', '1.500'],
      ['Salary', '45,000'],
      ['Meter reading', '13.450'],
    ]) {
      for (const shape of [
        { placeholder: '1' },
        { placeholder: '10' },
        { placeholder: '100.00' },
        { placeholder: 'e.g. 100' },
        { max: 100 },
        { max: 999 },
        { max: 9999, placeholder: '100' },
      ]) {
        const [entry] = buildFillPlan(
          [field({ inputType: 'number', label, ...shape })],
          factsFromText(`Rechnung\n${label}: ${value}`),
        ).entries
        expect([label, shape, entry.action, entry.value]).toEqual([
          label,
          shape,
          'skip',
          undefined,
        ])
        expect(entry.reason).toContain('could be')
      }
    }
  })

  /** What a number box gets from a whole text. */
  const fromText = (
    label: string,
    text: string,
    overrides: Partial<FormField> = {},
  ) =>
    buildFillPlan(
      [field({ inputType: 'number', label, ...overrides })],
      factsFromText(text),
    ).entries[0]

  it('are left when a range goes on in the next line', () => {
    for (const [label, value, next] of [
      ['Salary', '$80,000-', '$95,000 per year'],
      ['Budget', '5.000,00-', '8.000,00 €'],
      ['Budget', '5.000,00 €-', '8.000,00 €'],
      ['Price', '€50-', '€60'],
      ['Price', '€50 -', '€60'],
      ['Price', '€50.00–', '€60.00'],
      ['Price', '€50.00 —', '€60.00'],
      ['Price', '€50.00−', '€60.00'],
      ['Price', '50.00 EUR-', 'EUR 60.00'],
      ['Price', 'kr 50.00-', 'kr 60.00'],
      ['Weight', '72.5-', '75 kg'],
      ['GPA', '3.5-', '4.0'],
      ['Price', '$.50-', '$.75'],
      ['Price', '$50.00-', '~$60.00'],
      ['Price', '$50.00-', '~ 60'],
    ])
      for (const gap of ['\n', '\n\n', '\r\n', '\n\f', '\nPage 2 of 3\n'])
        for (const word of ['', 'to ', 'bis ', '- ', 'up to ']) {
          const text = `Offer\n${label}: ${value}${gap}${word}${next}\nPlace: Bonn`
          const { action, reason } = fromText(label, text)
          expect([text, action]).toEqual([text, 'skip'])
          expect(reason).toContain(value.slice(0, 3))
          expect(reason).toContain(next)
        }
    expect(fromText('Price', 'Price: $50.00-\nnet per month').action).toBe(
      'skip',
    )
    // The dash may also be missing.
    expect(fromText('Salary', 'Salary: $80,000\nto $95,000').action).toBe(
      'skip',
    )
    // In a table read cell by cell the balance may just as well follow.
    expect(fromText('Credit', 'Credit: 50.00-\n1,200.00').action).toBe('skip')
    // A text box takes the line as it is.
    expect(
      fromText('Salary', 'Salary: $80,000-\n$95,000', { inputType: 'text' })
        .value,
    ).toBe('$80,000-')
  })

  it('keep the minus or the cents when the next line is something else', () => {
    for (const [label, text, value] of [
      ['Credit', 'Credit: 50.00-\nBalance: 1,200.00', '-50'],
      ['Credit', 'Credit: 50.00-\n\nBalance: 1,200.00', '-50'],
      ['Credit', 'Credit: 50.00-', '-50'],
      ['Credit', 'Credit: 50.00-\nEUR account\n12', '-50'],
      ['Total', 'Gutschrift\nTotal: 1.250,00- EUR\nDatum: 03.11.2026', '-1250'],
      ['Total', 'Gutschrift\nTotal: 1.250,00- EUR\n1.200,00 EUR', '-1250'],
      ['Miete', 'Miete: 850,-\n3 Zimmer', '850'],
      ['Preis', 'Preis: 12.-\n15.-', '12.00'],
      ['Price', 'Price: $50\n$60', '50'],
      ['Price', 'Price: $50\nTo order: 5', '50'],
    ])
      expect([text, fromText(label, text).value]).toEqual([text, value])
  })

  it('get no minus from behind when they take no negative numbers', () => {
    for (const min of [0, 1])
      for (const value of ['50.00-', '$12.50-', '1.250,00- EUR', '$(50.00)']) {
        const { action, reason } = fromText('Credit', `Credit: ${value}`, {
          min,
        })
        expect([value, action]).toEqual([value, 'skip'])
        expect(reason).toContain(value)
      }
    expect(fromText('Credit', 'Credit: 50.00-', { min: -100 }).value).toBe(
      '-50',
    )
  })

  it('take the dash of a list for no minus', () => {
    for (const text of [
      'Fees: - $50 registration\n- $20 materials',
      'Fees: - $50\n- $20',
      'Fees: - 50.00 € per head',
    ])
      expect([text, fromText('Fees', text).action]).toEqual([text, 'skip'])
    for (const [text, value] of [
      ['Fees: - $50.00', '-50'],
      ['Fees: - 50,00 EUR', '-50'],
      ['Fees: -$50.00 refund', '-50'],
      ['Fees: - 72.5 kg', '-72.5'],
    ])
      expect([text, fromText('Fees', text).value]).toEqual([text, value])
  })

  it('compare a negative number with the limits as a negative one', () => {
    expect(written('-45.000', { min: -100000, max: -1000 }).value).toBe(
      '-45000',
    )
    expect(written('-45.000', { min: 1000 }).error).toContain('could be')
  })

  it('read the limits of the box from the page', () => {
    const { document } = parseHTML(
      '<body><input type="number" name="gpa" min="0" max="4.0"><input name="a"></body>',
    )
    const read = new Function(
      'document',
      `return (${readFormInPage.toString()})({ maxFields: 9 })`,
    )(document).fields
    expect([read[0].min, read[0].max, 'min' in read[1]]).toEqual([0, 4, false])
  })
})

describe('a birthday asked for in three fields', () => {
  const two = (value: number) => String(value).padStart(2, '0')
  const count = (length: number, text: (n: number) => string) =>
    Array.from({ length }, (_, index) => text(index + 1))
  const parts = [
    field({
      id: 'f1',
      kind: 'select',
      label: 'Day of birth',
      options: choices(...count(31, two)),
    }),
    field({ id: 'f2', label: 'Month of birth' }),
    field({ id: 'f3', label: 'Year of birth' }),
  ]
  const values = (dob: string, dateOrder?: 'dmy' | 'mdy') =>
    buildFillPlan(parts, factsFromData({ dob }), { dateOrder }).entries.map(
      (entry) => entry.value,
    )

  it('finds the day in a list written with leading zeros', () => {
    expect(values('1990-04-03')).toEqual(['03', '4', '1990'])
  })

  it('reads an ambiguous date the way dateOrder says', () => {
    expect(values('03/04/1990', 'dmy')).toEqual(['03', '4', '1990'])
    expect(values('03/04/1990', 'mdy')).toEqual(['04', '3', '1990'])
    expect(values('03/04/1990')).toEqual([undefined, undefined, undefined])
  })

  const months = (locale: string) =>
    count(12, (n) =>
      new Intl.DateTimeFormat(locale, { month: 'long' }).format(
        new Date(2000, n - 1, 15),
      ),
    )
  /** Label of the option for day 3 or month 4, from values starting at `first`. */
  const chosen = (
    concept: 'bday-day' | 'bday-month',
    labels: string[],
    first: number,
  ) =>
    matchOption(
      concept === 'bday-day' ? '3' : '4',
      labels.map((label, index) => ({ value: String(index + first), label })),
      concept,
    )?.option.label

  it('goes by the day and month shown, not by the values behind them', () => {
    for (const first of [0, 1]) {
      expect(chosen('bday-month', months('en'), first)).toBe('April')
      expect(chosen('bday-month', months('de'), first)).toBe('April')
      expect(chosen('bday-month', months('fr'), first)).toBe('avril')
      expect(chosen('bday-month', count(12, two), first)).toBe('04')
      expect(chosen('bday-day', count(31, two), first)).toBe('03')
      expect(chosen('bday-day', count(31, String), first)).toBe('3')
    }
    // "0" can also stand for the heading of the list.
    expect(chosen('bday-month', ['Mois', ...months('fr')], 0)).toBe('avril')
  })

  it('finds days and months written with their unit', () => {
    expect(
      chosen(
        'bday-day',
        count(31, (n) => `${n}日`),
        1,
      ),
    ).toBe('3日')
    expect(
      chosen(
        'bday-day',
        count(31, (n) => `${n}일`),
        0,
      ),
    ).toBe('3일')
    expect(
      chosen(
        'bday-month',
        count(12, (n) => `${n}月`),
        0,
      ),
    ).toBe('4月')
    expect(
      chosen(
        'bday-month',
        count(12, (n) => `${n}월`),
        1,
      ),
    ).toBe('4월')
    expect(chosen('bday-month', ['04 - April', '05 - May'], 0)).toBe(
      '04 - April',
    )
    expect(chosen('bday-day', ['1', '2'], 1)).toBeUndefined()
  })
})

describe('labels in other scripts', () => {
  it('match a fact or an override with the same label', () => {
    const fields = ['氏名', 'Имя', 'Straße'].map((label, index) =>
      field({ id: `f${index + 1}`, label }),
    )
    const plan = buildFillPlan(
      fields,
      factsFromData({ 氏名: '山田 太郎', Straße: 'Hauptstr. 1' }),
      { overrides: [{ field: 'Имя', value: 'Ада' }] },
    )
    expect(plan.entries.map((entry) => entry.value)).toEqual([
      '山田 太郎',
      'Ада',
      'Hauptstr. 1',
    ])
  })

  it('still show the known words inside them', () => {
    expect(fieldConcept(field({ label: 'Emailアドレス' }))?.concept).toBe(
      'email',
    )
    expect(fieldConcept(field({ label: '☎️ Phone' }))?.confidence).toBe(0.92)
    expect(isSensitiveLabel('CVVコード')).toBe(true)
    expect(normalizeLabel('Größe')).toBe('große')
  })

  it('do not take a country whose name only starts the same', () => {
    const country = (raw: string, ...labels: string[]) =>
      matchOption(raw, choices(...labels), 'country')?.option.label
    expect(country('インドネシア', 'インド', '日本')).toBeUndefined()
    expect(country('인도네시아', '인도', '일본')).toBeUndefined()
    expect(country('日本', 'インド', '日本')).toBe('日本')
  })

  it('find a number written with its unit', () => {
    const list = Array.from({ length: 12 }, (_, index) => `${index + 1}人`)
    const people = field({
      kind: 'select',
      label: 'People',
      options: choices(...list),
    })
    const entry = (value: string) =>
      buildFillPlan([people], factsFromData({ people: value })).entries[0]
    expect(entry('1')).toMatchObject({ value: '1人', confidence: 0.9 })
    expect(entry('11').value).toBe('11人')
    expect(picked('10', '10万', '5万')).toBeUndefined()
  })
})

describe('fields about someone or something else', () => {
  const me = {
    name: 'Ada Lovelace',
    email: 'ada@example.com',
    phone: '+1 555 123 4567',
    city: 'London',
    address: '12 Hill Street',
    'date of birth': '1990-04-03',
  }
  const planOf = (
    fields: Array<Partial<FormField>>,
    facts: ReturnType<typeof factsFromData>,
  ) =>
    buildFillPlan(
      fields.map((item, index) => field({ id: `f${index + 1}`, ...item })),
      facts,
    ).entries
  /** What each field would be filled with, or undefined when it is left. */
  const filled = (
    fields: Array<Partial<FormField>>,
    data: Record<string, unknown>,
  ) => planOf(fields, factsFromData(data)).map((entry) => entry.value)
  const left = (fields: Array<Partial<FormField>>) =>
    expect(
      fields.map((item, index) => [item, filled(fields, me)[index]]),
    ).toEqual(fields.map((item) => [item, undefined]))

  it('do not take the own details, whatever the label calls them', () => {
    left(
      [
        "Father's name",
        'Fathers Name',
        'Mothers name',
        'Husbands name',
        'Guardians name',
        "Stepfather's name",
        'Nominee name',
        'Guarantor name',
        'Co-applicant name',
        'Sponsor email',
        'GP name',
        'GP phone',
        "Friend's email",
        'Name of relative',
        'Name des Vaters',
        'Vorname des Kindes',
        'Notfallkontakt Telefon',
        "Mother's maiden name",
        'Emergency contact phone',
        'Next of kin address',
        'Parent/Guardian email',
        'Name(s) of witness(es)',
        'School name',
        'University email',
        'Project name',
        'Bank name',
        'City of birth',
        'Country of birth',
        'Previous address',
        "Child's date of birth",
      ].map((label) => ({ label })),
    )
    left([{ label: 'Referee email', inputType: 'email' }])
  })

  it('do not take them when only the name, the id or the section says so', () => {
    left(
      [
        'emergency_contact_name',
        'father_name',
        'spouse[name]',
        'referee1_name',
        'event_name',
      ].map((name) => ({ label: 'Name', name })),
    )
    left([
      { label: 'Phone', name: 'emergency_phone' },
      { label: 'Email', htmlId: 'guardianEmail' },
    ])
    left(
      [
        'Emergency contact',
        'Parent or guardian',
        'Parents',
        'Partner',
        'Wife',
        'Your child',
        'Dependants',
        'Landlord',
        'Witness',
        'Doctor',
        'Spouses details',
        'School details',
      ].flatMap((section) => [
        { label: 'Name', section },
        { label: 'Email', section },
      ]),
    )
  })

  it('take the facts about them, which never land in the own fields', () => {
    const data = {
      emergencyContact: { name: 'Grace Hopper', phone: '+1 555 000 1111' },
      "father's name": 'George',
      wife: { email: 'w@example.com' },
      guardian: { name: 'Jane' },
    }
    const fields = [
      { label: 'Name' },
      { label: 'Your phone number' },
      { label: 'Name', section: 'Emergency contact' },
      { label: 'Phone number', name: 'emergency_phone' },
      { label: 'Emergency contact phone' },
      { label: 'Fathers name' },
      { label: 'Spouse email' },
      { label: 'Parent/guardian name' },
    ]
    const theirs = [
      'Grace Hopper',
      '+1 555 000 1111',
      '+1 555 000 1111',
      'George',
      'w@example.com',
      'Jane',
    ]
    expect(filled(fields, { ...data, ...me })).toEqual([
      'Ada Lovelace',
      '+1 555 123 4567',
      ...theirs,
    ])
    expect(filled(fields, data)).toEqual([undefined, undefined, ...theirs])
  })

  it('take a bare name only where a name is asked for', () => {
    const data = { 'emergency contact': 'Grace Hopper', father: 'George' }
    const labels = [
      'Emergency contact name',
      'Emergency contact phone',
      'Emergency contact email',
      'Emergency contact address',
      'Relationship to emergency contact',
      "Father's name",
      "Father's occupation",
      "Father's date of birth",
      "Father's phone",
      "Father's place of work",
    ]
    expect(
      filled(
        labels.map((label) => ({ label })),
        data,
      ),
    ).toEqual(
      labels.map((label) =>
        label === 'Emergency contact name'
          ? 'Grace Hopper'
          : label === "Father's name"
            ? 'George'
            : undefined,
      ),
    )
    expect(
      filled([{ label: 'Emergency contact name' }], {
        'emergency contact': '+1 555 000 1111',
      }),
    ).toEqual([undefined])
    expect(filled([{ label: 'Number of children' }], { children: 2 })).toEqual([
      '2',
    ])
  })

  it('keep several people apart', () => {
    const both = {
      emergencyContacts: [
        { name: 'Grace', phone: '111 111 1111' },
        { name: 'Alan', phone: '222 222 2222' },
      ],
      referees: [
        { name: 'Edsger', email: 'e@example.com' },
        { name: 'Barbara', email: 'b@example.com' },
      ],
    }
    const pair = (one: Partial<FormField>, two: Partial<FormField>) =>
      filled([one, two], both)
    const names = ['Grace', 'Alan']
    const box = (label: string, section: string, name = '') => ({
      label,
      section,
      name,
    })
    expect(
      pair(
        box('Name', 'Emergency contact 1'),
        box('Name', 'Emergency contact 2'),
      ),
    ).toEqual(names)
    expect(
      pair(
        box('Phone', 'Emergency contact 1'),
        box('Phone', '2. Second emergency contact'),
      ),
    ).toEqual(['111 111 1111', '222 222 2222'])
    expect(
      pair({ label: 'Referee 1 email' }, { label: 'Referee 2 email' }),
    ).toEqual(['e@example.com', 'b@example.com'])
    expect(
      pair(
        { label: 'Emergency contact name 1' },
        { label: 'Emergency contact name 2' },
      ),
    ).toEqual(names)
    // Counted from 0 in the code of the page, or not counted at all.
    expect(
      pair(
        box('Name', '', 'emergency_contacts[0][name]'),
        box('Name', '', 'emergency_contacts[1][name]'),
      ),
    ).toEqual(names)
    expect(
      pair(
        box('Name', 'Emergency contacts'),
        box('Name', 'Emergency contacts'),
      ),
    ).toEqual(names)
    // One contact is not both.
    expect(
      filled([{ label: 'Referee 1 name' }, { label: 'Referee 2 name' }], {
        referee: { name: 'Edsger' },
      }),
    ).toEqual(['Edsger', undefined])
  })

  it('tell the husband from the wife', () => {
    expect(
      filled(
        [
          { label: "Husband's name" },
          { label: "Wife's name" },
          { label: 'Spouse name' },
        ],
        { husband: { name: 'Bob' } },
      ),
    ).toEqual(['Bob', undefined, 'Bob'])
  })

  it('stay out of the own details in a text', () => {
    const own = [
      { label: 'Full name' },
      { label: 'Email', inputType: 'email' },
      { label: 'Phone', inputType: 'tel' },
    ]
    const fromText = (text: string, fields = own) =>
      planOf(fields, factsFromText(text)).map((entry) => entry.value)
    const theirs = `Emergency contact phone: +1 555 000 1111
Referee email: grace@example.com`
    expect(fromText(theirs)).toEqual([undefined, undefined, undefined])
    const parts = `Emergency contact:
Name: Grace Hopper
Phone: +1 555 000 1111

REFEREES

Dr Alan Turing, alan@example.com

Prof Barbara Liskov, phone +1 555 000 2222`
    expect(fromText(parts)).toEqual([undefined, undefined, undefined])
    expect(
      fromText(parts, [
        { label: 'Emergency contact name' },
        { label: 'Emergency contact phone' },
      ] as typeof own),
    ).toEqual(['Grace Hopper', '+1 555 000 1111'])
    expect(
      fromText(
        `${parts}\n\nCONTACT\nAda Lovelace\nada@example.com\nMobile +1 555 123 4567\n${theirs}`,
      ),
    ).toEqual([undefined, 'ada@example.com', '+1 555 123 4567'])
  })

  it('leave the contact details of a CV with a job title alone', () => {
    const own = [
      { label: 'Email', inputType: 'email' },
      { label: 'Phone', inputType: 'tel' },
    ]
    const fromText = (text: string, fields: Array<Partial<FormField>> = own) =>
      planOf(fields, factsFromText(text)).map((entry) => entry.value)
    const mine = ['ada@x.dev', '+44 20 7946 0958']
    for (const title of [
      'Teacher',
      'Manager',
      'Project Manager',
      'PROJECT MANAGER',
      'Accountant',
      'Dentist',
      'Lawyer',
      'Doctor',
      'Supervisor',
      'Partner',
      'Referee',
      'The Guardian',
      'Emergency Physician',
    ]) {
      const labelled = `Ada Lovelace\n${title}\nEmail: ada@x.dev\nPhone: +44 20 7946 0958`
      const plain = `Ada Lovelace\n${title}\nada@x.dev\nTel +44 20 7946 0958`
      expect([title, ...fromText(labelled)]).toEqual([title, ...mine])
      expect([title, ...fromText(plain)]).toEqual([title, ...mine])
      expect(
        fromText(labelled, [{ label: `${title} email`, inputType: 'email' }]),
      ).toEqual([undefined])
    }
    for (const text of [
      'Ada Lovelace | Project Manager | ada@x.dev | Tel +44 20 7946 0958',
      'Ada Lovelace, Teacher, ada@x.dev, Tel +44 20 7946 0958',
      'Ada Lovelace - Teacher - ada@x.dev - Tel +44 20 7946 0958',
      'Ada Lovelace Teacher ada@x.dev Tel +44 20 7946 0958',
      'Ada Lovelace, mother of two, ada@x.dev, phone +44 20 7946 0958',
      'Ada Lovelace\nChild Psychologist, ada@x.dev, phone +44 20 7946 0958',
      'Ada Lovelace\nEmergency Nurse | ada@x.dev | phone +44 20 7946 0958',
      'I am a father of two. My email is ada@x.dev and my phone is +44 20 7946 0958.',
      'My name is Ada, my email is ada@x.dev, my phone is +44 20 7946 0958, and I am a teacher',
      'I am a teacher and my email is ada@x.dev, phone +44 20 7946 0958',
      'Dear Hiring Manager:\nI am keen. Write to ada@x.dev or phone +44 20 7946 0958.',
      'Dear Parents:\nWrite to ada@x.dev or phone +44 20 7946 0958.',
      'Ada Lovelace\nInterests\nDogs\nEmail: ada@x.dev\nPhone: +44 20 7946 0958',
      'Experience with children:\nEmail: ada@x.dev\nPhone: +44 20 7946 0958',
      'Ada Lovelace\nada@x.dev\nPhone +44 20 7946 0958\nReferee email: bob@x.dev',
    ]) {
      expect([text, ...fromText(text)]).toEqual([text, ...mine])
    }
    expect(
      fromText('Work experience\nManager\nCompany: Acme', [
        { label: 'Company' },
      ]),
    ).toEqual(['Acme'])
    expect(fromText('Julia Child\nada@x.dev', [{ label: 'Name' }])).toEqual([
      'Julia Child',
    ])
  })

  it("keep somebody else's details in a line out of the own fields", () => {
    const own = [
      { label: 'Email', inputType: 'email' },
      { label: 'Phone', inputType: 'tel' },
    ]
    for (const line of [
      'Referee: Grace Hopper, bob@x.dev, phone +1 555 000 1111',
      'Emergency contact: Grace Hopper, phone +1 555 000 1111',
      'Emergency contact Grace Hopper, phone +1 555 000 1111',
      'My father George, bob@x.dev, phone +1 555 000 1111',
      'My manager is Grace Hopper, bob@x.dev',
      'Manager: bob@x.dev',
      'Reported to manager Grace Hopper, bob@x.dev',
      'In case of emergency call Grace Hopper on phone +1 555 000 1111',
      'Manager: Grace Hopper, bob@x.dev, phone +1 555 000 1111',
      "Teacher's email: bob@x.dev",
      'Parent/guardian email: bob@x.dev',
      "My referee's email is bob@x.dev",
      'Contact my manager at bob@x.dev',
      'Tel (emergency): +1 555 000 1111',
      'bob@x.dev (referee)',
      'Company phone: +1 555 000 1111',
      'My manager\nbob@x.dev\nphone +1 555 000 1111',
      'Manager contact details\nEmail: bob@x.dev\nPhone: +1 555 000 1111',
      'Name: Ada\n\nManager\nName: Grace\nEmail: bob@x.dev\nPhone: +1 555 000 1111',
    ]) {
      expect([
        line,
        ...planOf(own, factsFromText(line)).map((entry) => entry.value),
      ]).toEqual([line, undefined, undefined])
    }
    expect(
      planOf(
        own,
        factsFromText('Referee email: bob@x.dev. My own email is ada@x.dev'),
      )[0].value,
    ).toBe('ada@x.dev')
  })

  it('are not made of every label that mentions somebody', () => {
    const own = {
      name: 'Ada Lovelace',
      email: 'ada@x.dev',
      phone: '+44 20 7946 0958',
      address: '12 Hill Street',
    }
    const theirs = (who: string) => ({
      name: `${who} Name`,
      email: `${who.toLowerCase()}@x.dev`,
      phone: '+1 555 000 1111',
      address: '99 Far Road',
    })
    const all = {
      ...own,
      emergencyContact: theirs('Grace'),
      partner: theirs('Bob'),
      manager: theirs('Max'),
      parent: theirs('Pat'),
      children: theirs('Kim'),
      teacher: theirs('Tom'),
      agent: theirs('Alf'),
    }
    for (const [label, value] of [
      ['Mobile number (for emergency use)', own.phone],
      ['Mobile number for emergency use', own.phone],
      ['Phone number we can call in an emergency', own.phone],
      ['Phone number we can call in case of emergency', own.phone],
      ['Email address (never shared with partners)', own.email],
      ['Email address, never shared with partners', own.email],
      ["Email address (not your manager's)", own.email],
      ["Your name and your partner's name", own.name],
      ['Phone (our agent will call you)', own.phone],
      ['Phone, our agent will call you', own.phone],
      ['Address (where your children live)', own.address],
      ['Name of person completing this form for the child', own.name],
      ['Name (as known to your teacher)', own.name],
      ['Your name (parent or guardian)', own.name],
      ['Phone number (incl. GPS)', own.phone],
      ["Phone number (or your partner's)", own.phone],
      ['If you are a parent, your name', own.name],
      ['Applicant / agent name', own.name],
      ['Name your teacher uses', own.name],
      ["Name for your doctor's records", own.name],
    ]) {
      const fields = [{ label }]
      expect([label, ...filled(fields, all)]).toEqual([label, value])
      expect([label, ...filled(fields, own)]).toEqual([label, value])
    }
    for (const [label, value] of [
      ['Name (parent)', 'Pat Name'],
      ['Phone (emergency contact)', '+1 555 000 1111'],
      ['Phone number for your emergency contact', '+1 555 000 1111'],
      ['Phone number to reach your emergency contact', '+1 555 000 1111'],
      ['Name of person to call in an emergency', 'Grace Name'],
      ['Name and email address of your manager', 'max@x.dev'],
      ["Partner's full name", 'Bob Name'],
      ['Emergency contact (not your partner) phone', '+1 555 000 1111'],
      ['Email - partner', 'bob@x.dev'],
      ['Full name (as on passport), parent', 'Pat Name'],
      ['Name of current line manager', 'Max Name'],
      ['Email for your direct manager', 'max@x.dev'],
      ['Address where your partner lives', '99 Far Road'],
    ]) {
      const fields = [{ label }]
      expect([label, ...filled(fields, all)]).toEqual([label, value])
      expect([label, ...filled(fields, own)]).toEqual([label, undefined])
    }
    for (const label of [
      "Name of your child's teacher",
      "Name of your child's school",
    ])
      expect([label, ...filled([{ label }], all)]).toEqual([label, undefined])
    expect(
      filled(
        [
          { label: 'Your name', name: 'parent_name' },
          {
            label: 'Email',
            section: 'Your details (our agent will contact you)',
          },
          { label: 'Email', section: 'Details of your partner' },
        ],
        all,
      ),
    ).toEqual([own.name, own.email, 'bob@x.dev'])
  })

  it('are found quickly in a very long text', () => {
    for (const text of [
      'manager\n'.repeat(25_000),
      `a${' \t'.repeat(100_000)}b`,
      `Invoice\nTotal: 12,50\n${'123 '.repeat(100_000)}`,
    ]) {
      const start = performance.now()
      factsFromText(text)
      expect(performance.now() - start).toBeLessThan(1500)
    }
  })

  it('are not made of a heading that only mentions a role', () => {
    const fields = (section: string) =>
      ['Name', 'Email', 'Phone'].map((label) => ({ label, section }))
    for (const section of [
      'Become a partner',
      'Become a foster parent',
      'Join as an agent',
      'Find an agent',
      'Find a local agent',
      'Ask a doctor',
      'Contact an agent',
      'Contact the property manager',
      'Contact landlord',
      'Get in touch with an agent',
      'Book a doctor',
      "Book a doctor's appointment",
      'Volunteer as a teacher',
      'Contact a real estate agent',
      'Connect with an agent',
      'Message landlord',
      'Schedule an appointment with a doctor',
      'Schedule an appointment with your doctor',
      'Book a free consultation with one of our tax lawyers',
      'Arrange a viewing with the agent',
      'Request a call back from an agent',
      'Doctor appointment',
      'Pet adoption',
      'Pet insurance',
      'Kids club booking',
      'Your manager will see this',
    ]) {
      expect([section, ...filled(fields(section), me)]).toEqual([
        section,
        'Ada Lovelace',
        'ada@example.com',
        me.phone,
      ])
    }
    for (const section of [
      'Emergency contact',
      'Your emergency contact will be notified',
      'About your child',
      'Your manager',
      'Agent',
      'Information about your doctor',
      'Contact your landlord',
      "Contact a real estate agent's details",
      'Get the name of a doctor',
      'Get the phone number of the agent',
      'Contact information for the doctor',
      'Schedule an appointment with a doctor: doctor details',
      'Add a real estate agent',
      'Doctor',
      "Doctor's details",
      'Doctor appointment contact person',
      'Doctor visits',
      'Doctor visit',
      'Refer a doctor',
      'Contact details of the doctor',
      'Contact the doctor details',
      'Contact person (landlord)',
      'Contact: landlord',
      'Contact teacher',
      'Landlord contact',
      'Pet',
      'Register a child',
    ]) {
      expect([section, ...filled(fields(section), me)]).toEqual([
        section,
        undefined,
        undefined,
        undefined,
      ])
    }
  })

  it('keep the own details out of the fields of an agent or a doctor', () => {
    for (const [section, role] of [
      ['Contact a real estate agent', 'Agent'],
      ['Schedule an appointment with a doctor', 'Doctor'],
    ]) {
      const fields = ['Name', `${role}'s name`, `${role} phone`, 'Email'].map(
        (label) => ({ label, section }),
      )
      expect(filled(fields, me)).toEqual([
        'Ada Lovelace',
        undefined,
        undefined,
        'ada@example.com',
      ])
      // Nor the details of the agent into the own fields.
      expect(
        filled(fields, {
          [role]: { name: 'Bob Ray', phone: '+1 555 000 9999' },
        }),
      ).toEqual([undefined, 'Bob Ray', '+1 555 000 9999', undefined])
    }
  })

  it('do not take the currency NOK for the next of kin', () => {
    for (const label of ['Amount (NOK)', 'Total amount NOK', 'NOK amount']) {
      expect([label, ...filled([{ label }], { amount: 500 })]).toEqual([
        label,
        '500',
      ])
    }
    expect(filled([{ label: 'Amount' }], { 'amount NOK': 500 })).toEqual([
      '500',
    ])
    const kin = { NOK: { name: 'Grace', phone: '+1 555 000 1111' } }
    expect(
      filled([{ label: 'NOK name' }, { label: 'Phone (NOK)' }], kin),
    ).toEqual(['Grace', '+1 555 000 1111'])
  })

  it('leaves the usual labels as they were', () => {
    expect(
      filled(
        [
          { label: 'Full name' },
          { label: 'Contact email address' },
          { label: 'Date of birth (YYYY-MM-DD)' },
          { label: 'City', section: 'School application' },
          { label: 'Email', section: 'Partner registration' },
          { label: 'Email', name: 'event_registration[email]' },
          { label: 'Email address for project updates' },
          { label: 'Address', section: 'Event details and delivery' },
        ],
        me,
      ),
    ).toEqual([
      'Ada Lovelace',
      'ada@example.com',
      '1990-04-03',
      'London',
      'ada@example.com',
      'ada@example.com',
      'ada@example.com',
      '12 Hill Street',
    ])
  })
})

describe('details of the company', () => {
  const value = (
    item: Partial<FormField>,
    data: Record<string, unknown> | string,
  ) =>
    buildFillPlan(
      [field(item)],
      typeof data === 'string' ? factsFromText(data) : factsFromData(data),
    ).entries[0].value
  const me = {
    company: 'Acme Ltd',
    website: 'https://ada.dev',
    portfolio: 'https://ada.dev/work',
    email: 'ada@ada.dev',
    phone: '+1 555 123 4567',
    address: '12 Hill Street',
    city: 'London',
  }

  it("get neither the company's name nor the person's own details", () => {
    for (const label of [
      'Company website',
      "Company's website",
      'Company URL',
      'Organization website',
      'Organisation website',
      'Employer website',
      'Business website',
      'Website of your company',
      'Company phone',
      'Company address',
      'Company email',
      'City of your employer',
      'Company size',
      'Company registration number',
    ]) {
      expect([label, value({ label }, me)]).toEqual([label, undefined])
    }
    for (const item of [
      { label: 'Company website', inputType: 'url' },
      { label: 'Website', name: 'company_website' },
      { label: 'Website', section: 'Company details' },
    ]) {
      expect([item, value(item, me)]).toEqual([item, undefined])
    }
  })

  it('get the facts about the company, which stay out of the own fields', () => {
    const data = {
      company: { name: 'Acme Ltd', website: 'https://acme.test', phone: '123' },
    }
    const site = 'https://acme.test'
    expect(value({ label: 'Company website' }, data)).toBe(site)
    expect(value({ label: 'Website of your employer' }, data)).toBe(site)
    expect(value({ label: 'Organisation URL' }, { companyWebsite: site })).toBe(
      site,
    )
    expect(value({ label: 'Company phone' }, data)).toBe('123')
    expect(value({ label: 'Company' }, data)).toBe('Acme Ltd')
    for (const label of ['Name', 'Website', 'Phone']) {
      expect([label, value({ label }, data)]).toEqual([label, undefined])
    }
    expect(
      value({ label: 'Phone' }, 'Company phone: +1 555 000 1111'),
    ).toBeUndefined()
    expect(
      value({ label: 'Phone' }, 'Company: Acme, phone +1 555 123 4567'),
    ).toBe('+1 555 123 4567')
  })

  it('leave the company name where it was', () => {
    for (const item of [
      { label: 'Company' },
      { label: 'Company name' },
      { label: 'Current or most recent employer' },
      { label: 'Name of your organisation' },
      { label: 'Company you work for' },
      { label: 'Company name (as on your website)' },
      { label: 'Name', name: 'company_name' },
      { label: 'Name', section: 'Company details' },
    ]) {
      expect([item, value(item, { name: 'Ada', ...me })]).toEqual([
        item,
        'Acme Ltd',
      ])
    }
    expect(value({ label: 'Personal website' }, me)).toBe('https://ada.dev')
    expect(value({ label: 'Work email' }, me)).toBe('ada@ada.dev')
  })
})

describe('an address line 3', () => {
  const data = { address: '12 Main St', 'address line 2': 'Apt 4' }

  it('does not repeat line 1 or line 2', () => {
    for (const item of [
      { label: 'Address line 3' },
      { label: 'Address line 3', autocomplete: 'address-line3' },
    ]) {
      const [entry] = buildFillPlan([field(item)], factsFromData(data)).entries
      expect([item, entry?.action, entry?.value]).toEqual([
        item,
        'skip',
        undefined,
      ])
    }
  })
})

it('takes the family name first from a name in East Asian script', () => {
  expect(splitPersonName('山田 太郎')).toEqual({
    family: '山田',
    given: '太郎',
  })
  expect(splitPersonName('김 민준')).toEqual({ family: '김', given: '민준' })
  expect(splitPersonName('Taro Yamada')).toEqual({
    family: 'Yamada',
    given: 'Taro',
  })
})

describe('loose word matches', () => {
  it('keeps one-word matches below the default fill limit', () => {
    const plan = buildFillPlan(
      [
        field({ id: 'f1', label: 'Visa status' }),
        field({ id: 'f2', label: 'Previous salary' }),
        field({ id: 'f3', label: 'Expected salary' }),
        field({ id: 'f4', label: 'Year of graduation' }),
      ],
      factsFromData({
        status: 'Single',
        salary: '50000',
        graduation: 'BSc Leeds',
      }),
    )
    expect(
      plan.entries.map((entry) => ({
        field: entry.field,
        value: entry.value,
        confidence: entry.confidence,
      })),
    ).toEqual([
      { field: 'f1', value: 'Single', confidence: 0.5 },
      { field: 'f2', value: '50000', confidence: 0.5 },
      { field: 'f3', value: '50000', confidence: 0.5 },
      { field: 'f4', value: 'BSc Leeds', confidence: 0.5 },
    ])
  })

  it('still fills when several words match or the label only asks for the fact', () => {
    const planned = (label: string, data: Record<string, string>) => {
      const [entry] = buildFillPlan(
        [field({ label })],
        factsFromData(data),
      ).entries
      return [entry?.value, entry?.confidence]
    }
    expect(
      planned('Total years experience in sales', { 'years experience': '7' }),
    ).toEqual(['7', 0.6])
    expect(planned('Please enter your salary', { salary: '50000' })).toEqual([
      '50000',
      0.6,
    ])
    // The closer fact wins, whichever comes first.
    expect(
      planned('Your visa status today', {
        status: 'Single',
        'visa status': 'Granted',
      }),
    ).toEqual(['Granted', 0.6])
  })
})
