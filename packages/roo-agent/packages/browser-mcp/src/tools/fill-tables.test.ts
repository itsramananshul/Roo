import { describe, expect, it } from 'bun:test'
import { factsFromText } from './fill-plan'

/** Label and value of every fact, for rows written with "|" between the cells. */
function facts(...rows: string[]): Record<string, string> {
  const text = rows.map((row) => row.replace(/ ?\| ?/g, '\t')).join('\n')
  return Object.fromEntries(
    factsFromText(text).map(({ key, value }) => [key, value]),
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
