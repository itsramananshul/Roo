import { describe, expect, it } from 'bun:test'
import {
  buildFillPlan,
  type FormField,
  factsFromCsvRow,
  factsFromData,
  parseCsv,
} from './fill-plan'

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

/** What each field gets, or undefined when it is left alone or unsure. */
function filled(data: unknown, ...fields: Array<Partial<FormField>>) {
  const plan = buildFillPlan(
    fields.map((item, index) => field({ id: `f${index + 1}`, ...item })),
    factsFromData(data),
  )
  return plan.entries.map((entry) =>
    entry.action !== 'skip' && entry.confidence >= 0.6
      ? entry.display
      : undefined,
  )
}

describe('boxes next to a phone number', () => {
  const phone = '+44 20 7946 0958'
  const tel = { inputType: 'tel' }

  it('keeps the whole number out of parts, fax and type', () => {
    const boxes: Array<Partial<FormField>> = [
      { ...tel, label: 'Area code', autocomplete: 'tel-area-code' },
      { ...tel, label: 'Phone', autocomplete: 'tel-country-code' },
      { ...tel, label: 'Phone', autocomplete: 'tel-local' },
      { ...tel, label: 'Country code' },
      { ...tel, label: 'Fax' },
      { ...tel, label: '', name: 'fax_number' },
      { ...tel, label: 'ZIP code' },
      { label: 'Phone extension' },
      { label: 'Fax number' },
      { label: 'Phone type' },
    ]
    expect(filled({ phone }, ...boxes)).toEqual(boxes.map(() => undefined))
  })

  it('still fills boxes for the whole number', () => {
    const boxes: Array<Partial<FormField>> = [
      { ...tel, label: 'Phone' },
      { ...tel, label: 'WhatsApp' },
      { ...tel, label: 'Mobile for the delivery address' },
      { label: 'Phone (with area code)' },
      { label: 'Phone incl. area code' },
      { label: 'Area code and phone number' },
      { label: 'Phone / Fax number' },
      { label: 'Phone & ext.' },
      { label: 'Number', autocomplete: 'tel-national' },
    ]
    expect(filled({ phone }, ...boxes)).toEqual(boxes.map(() => phone))
  })

  it('fills the parts that the data names', () => {
    expect(
      filled(
        { phone, fax: '020 1111', 'area code': '020', 'phone extension': '89' },
        { ...tel, label: 'Fax number' },
        { ...tel, label: 'Code', autocomplete: 'tel-area-code' },
        { label: 'Ext.' },
        { ...tel, label: 'Phone' },
      ),
    ).toEqual(['020 1111', '020', '89', phone])
  })

  it('still chooses the country in a list of calling codes', () => {
    const options = ['France (+33)', 'United Kingdom (+44)'].map((label) => ({
      value: label,
      label,
    }))
    const list = { kind: 'select' as const, inputType: '', options }
    expect(
      filled(
        { country: 'United Kingdom', phone },
        { ...list, label: 'Phone country code' },
        { ...list, label: 'Country code', autocomplete: 'tel-country-code' },
      ),
    ).toEqual([options[1].label, options[1].label])
  })

  it('leaves three boxes behind one label alone', () => {
    const box = { ...tel, label: 'Phone' }
    expect(filled({ phone }, box, box, box)).toEqual([
      undefined,
      undefined,
      undefined,
    ])
    expect(
      filled(
        { phone_1: '555', phone_2: '123', phone_3: '4567' },
        { ...box, name: 'phone_1' },
        { ...box, name: 'phone_2' },
        { ...box, name: 'phone_3' },
      ),
    ).toEqual(['555', '123', '4567'])
  })
})

describe('a phone number in a box with limits', () => {
  const box = { inputType: 'tel', label: 'Phone' }
  const long = { ...box, pattern: '\\+?[0-9]{7,20}' }

  it('never builds a number that nobody has', () => {
    const cases: Array<[string, string | undefined]> = [
      ['+44 (0)20 7946 0958', '+442079460958'],
      ['+49(0)30/1234567', '+49301234567'],
      ['0044 (0) 20 7946 0958', '00442079460958'],
      ['555-123-4567 ext 89', '5551234567'],
      ['(555) 123-4567 x89', '5551234567'],
      ['555-111-2222 / 555-333-4444', '5551112222'],
      ['555-111-2222 (home), 555-333-4444 (work)', '5551112222'],
      ['555-111-2222 555-333-4444', undefined],
      ['030/1234567', '0301234567'],
      ['(555) 123-4567', '5551234567'],
    ]
    for (const [phone, expected] of cases)
      expect([phone, ...filled({ phone }, long)]).toEqual([phone, expected])
  })

  it('does so for a short box and a number box too', () => {
    expect(
      filled(
        { phone: '+44 (0)20 7946 0958 ext. 12' },
        { ...box, label: 'Mobile', maxLength: 13 },
        { label: 'Telephone', inputType: 'number' },
        box,
      ),
    ).toEqual(['+442079460958', '442079460958', '+44 (0)20 7946 0958 ext. 12'])
    expect(
      filled(
        { phone: '555-111-2222 555-333-4444' },
        { label: 'Phone', inputType: 'number' },
      ),
    ).toEqual([undefined])
  })
})

describe('questions that only mention a known detail', () => {
  const data = {
    state: 'California',
    address: '12 Main St',
    'job title': 'Engineer',
    company: 'Acme',
    email: 'ada@x.org',
    phone: '555-123-4567',
    name: 'Ada Lane',
    country: 'France',
    position: 'Engineer',
  }

  it('leaves them empty', () => {
    const labels = [
      'State your reason for applying',
      'Please state why you want to join our company',
      'Years at current address',
      'Number of years with current company',
      'How many years in your current position?',
      'How long have you lived at this address?',
      'Reason for leaving current company',
      'Reason for leaving (current company)',
      'Why do you want to work for our company?',
      'What do you know about our company?',
      'Have you ever worked for this company?',
      'Are you authorized to work in this country?',
      'Start date in current position',
      'Current position salary',
    ]
    for (const label of labels)
      expect([label, ...filled(data, { label, name: 'company' })]).toEqual([
        label,
        undefined,
      ])
  })

  it('still fills labels that ask for the detail', () => {
    const cases: Array<[string, string]> = [
      ['State', 'California'],
      ['State (if applicable)', 'California'],
      ['State / Province / Region', 'California'],
      ['State your full name', 'Ada Lane'],
      ['What is your current position?', 'Engineer'],
      ['Which company do you work for?', 'Acme'],
      ['What country are you from?', 'France'],
      ['How can we reach you? Email', 'ada@x.org'],
      ['Email address Why do we ask for this?', 'ada@x.org'],
      ['Phone number (how we contact you)', '555-123-4567'],
      ['Do you have a phone number?', '555-123-4567'],
      ['Your current address, in full', '12 Main St'],
    ]
    for (const [label, value] of cases)
      expect([label, ...filled(data, { label })]).toEqual([label, value])
  })

  it('takes an answer that the data holds', () => {
    const label = 'Years at current address'
    expect(filled({ [label]: '5' }, { label }, { label: 'Address' })).toEqual([
      '5',
      undefined,
    ])
    expect(
      filled(
        { company: 'Acme', 'reason leaving': 'Moved' },
        { label: 'Reason for leaving current company' },
      ),
    ).toEqual(['Moved'])
  })
})

describe('tables with other separators', () => {
  it('reads semicolons and tabs like commas', () => {
    const rows = [
      ['First name', 'Last name', 'Email'],
      ['Anna', 'Schmidt', 'anna@x.de'],
    ]
    for (const separator of [',', ';', '\t']) {
      const text = rows.map((cells) => `${cells.join(separator)}\n`).join('')
      const facts = factsFromCsvRow(text, 1)
      expect(facts.map(({ key, value }) => [key, value])).toEqual(
        rows[0].map((key, index) => [key, rows[1][index]]),
      )
    }
  })

  it('keeps the other signs inside the cells', () => {
    expect(parseCsv('Name;Betrag\r\nAnna;12,50\r\n"B;C";1,5\r\n')).toEqual([
      ['Name', 'Betrag'],
      ['Anna', '12,50'],
      ['B;C', '1,5'],
    ])
    expect(parseCsv('Name,Skills (a;b;c)\nAnna,JS;Go\nBen,C\n')).toEqual([
      ['Name', 'Skills (a;b;c)'],
      ['Anna', 'JS;Go'],
      ['Ben', 'C'],
    ])
    expect(parseCsv('Name\nAnna; Ben\n')).toEqual([['Name'], ['Anna; Ben']])
  })
})
