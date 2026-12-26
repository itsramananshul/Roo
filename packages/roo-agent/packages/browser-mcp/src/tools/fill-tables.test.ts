import { describe, expect, it } from 'bun:test'
import { buildFillPlan, type FormField, factsFromText } from './fill-plan'

/** Rows written with "|" between the cells. */
const table = (rows: readonly string[]) =>
  rows.map((row) => row.replace(/ ?\| ?/g, '\t')).join('\n')

/** Label and value of every fact. */
function facts(...rows: string[]): Record<string, string> {
  return Object.fromEntries(
    factsFromText(table(rows)).map(({ key, value }) => [key, value]),
  )
}

/** What a form with a text field for each of `labels` is filled in with. */
function filledIn(
  labels: readonly string[],
  ...rows: string[]
): Record<string, string | undefined> {
  const fields = labels.map(
    (label, index): FormField => ({
      id: `f${index + 1}`,
      kind: 'text',
      inputType: 'text',
      label,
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
    }),
  )
  const { entries } = buildFillPlan(fields, factsFromText(table(rows)))
  return Object.fromEntries(
    entries
      .filter((entry) => entry.action === 'fill')
      .map((entry) => [entry.label, entry.value]),
  )
}

describe('facts from table rows', () => {
  it('reads one label and value in a row', () => {
    expect(facts('First name | Ada', 'Shoe size | 7')).toEqual({
      'First name': 'Ada',
      'Shoe size': '7',
    })
    expect(facts('Total | | | €1,200.00')).toEqual({ Total: '€1,200.00' })
    expect(facts('Address | 12 High St', 'London')).toEqual({
      Address: '12 High St, London',
    })
  })

  it('reads several labels and values in a row', () => {
    const name = { 'First name': 'Ada', 'Last name': 'Lovelace' }
    expect(facts('First name: | Ada | Last name: | Lovelace')).toEqual(name)
    expect(facts('First name | Ada | Last name | Lovelace')).toEqual(name)
    expect(facts('First name: Ada | Last name: Lovelace')).toEqual(name)
    expect(facts('First name: | Ada | | Last name: | | Lovelace')).toEqual(name)
    expect(facts('First name | : | Ada | Last name | : | Lovelace')).toEqual(
      name,
    )
    expect(facts('City: | London | Postcode: | NW1 6XE')).toEqual({
      City: 'London',
      Postcode: 'NW1 6XE',
    })
    expect(facts('Address: | 12 High St | London')).toEqual({
      Address: '12 High St, London',
    })
    expect(facts('Preferred contact: | Email | City: | London')).toEqual({
      'Preferred contact': 'Email',
      City: 'London',
    })
  })

  it('reads the row under a heading, but not one of several', () => {
    const heading = 'First name | Last name | Email'
    expect(facts(heading, 'Ada | Lovelace | ada@example.com')).toEqual({
      'First name': 'Ada',
      'Last name': 'Lovelace',
      Email: 'ada@example.com',
    })
    expect(facts('Name | Department', 'Ada | Engineering')).toEqual({
      Name: 'Ada',
      Department: 'Engineering',
    })
    expect(
      facts('Name | Department', 'Ada | Engineering', 'Grace | Navy'),
    ).toEqual({})
    expect(facts(heading, ' | | ')).toEqual({})
  })

  it('takes nothing from a row that does not say what is what', () => {
    expect(facts('First name | Ada | Grace')).toEqual({})
    expect(facts('First name: | | Last name:')).toEqual({})
    expect(facts('Product | Price', 'Service | 5', 'Paper | 7')).toEqual({
      Service: '5',
      Paper: '7',
    })
    expect(facts(' | Q1 | Q2', 'Sales | 1 | 2')).toEqual({})
  })

  it('keeps the phone of an emergency contact with that person', () => {
    expect(
      facts('Emergency contact: | Grace Hopper | Phone: | 555 010 2030'),
    ).toEqual({
      'Emergency contact': 'Grace Hopper',
      'Emergency contact Phone': '555 010 2030',
    })
  })
})

describe('two phone numbers in a row', () => {
  it('never joins them', () => {
    const numbers = '020 7946 0958 | 020 7946 0999'
    for (const rows of [
      [' | Applicant | Co-applicant', `Phone | ${numbers}`],
      [' | Home | Mobile', `Phone | ${numbers}`],
      [`Phone (day / evening) | ${numbers}`],
      ['Phone | 020 7946 0958 | | 020 7946 0999'],
    ])
      expect(filledIn(['Phone'], ...rows)).toEqual({})
  })

  it('takes the number of a cell that says it is one', () => {
    expect(filledIn(['Phone'], 'Ada | Tel 020 7946 0958 | 24.12.2026')).toEqual(
      { Phone: '020 7946 0958' },
    )
    expect(
      filledIn(['Phone'], 'Tel | 020 7946 0958 | Fax | 020 7946 0999'),
    ).toEqual({ Phone: '020 7946 0958' })
    expect(filledIn(['Phone'], 'Phone | +44 | 20 7946 0958')).toEqual({
      Phone: '+44 20 7946 0958',
    })
  })
})
