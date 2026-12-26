import { describe, expect, it } from 'bun:test'
import { parseHTML } from 'linkedom'
import { FIND_OPTION_SOURCE } from './fill-form-page'
import { splitPersonName } from './fill-plan'
import { matchOption, parseDate } from './fill-values'

describe('a nationality in a list of countries', () => {
  const countries = [
    ['AF', 'Afghanistan'],
    ['AS', 'American Samoa'],
    ['IO', 'British Indian Ocean Territory'],
    ['PF', 'French Polynesia'],
    ['GB', 'United Kingdom'],
    ['US', 'United States'],
  ].map(([value, label]) => ({ value, label }))
  const picked = (raw: string, options = countries) =>
    matchOption(raw, options, 'nationality')?.option.label

  it('takes the country, never a territory that starts the same', () => {
    expect(picked('American')).toBe('United States')
    expect(picked('British')).toBe('United Kingdom')
    expect(picked('French')).toBeUndefined()
    expect(picked('Indian')).toBeUndefined()
    expect(matchOption('American', countries, 'country')?.option.value).toBe(
      'US',
    )
  })

  it('still takes a nationality and the start of a country', () => {
    const list = ['American', 'British citizen', 'Bosnia & Herzegovina'].map(
      (label) => ({ value: label, label }),
    )
    expect(picked('American', list)).toBe('American')
    expect(picked('British', list)).toBe('British citizen')
    expect(picked('Bosnia', list)).toBe('Bosnia & Herzegovina')
  })

  it('takes only the whole word in a dropdown that lists its options late', () => {
    const { document } = parseHTML(
      '<button></button><div role="option">American Samoa</div>',
    )
    const find = new Function(`return (${FIND_OPTION_SOURCE})`)()
    const trigger = document.querySelector('button')
    expect(find.call(trigger, 'American', true)).toBeNull()
    expect(find.call(trigger, 'American Samoa', true)).not.toBeNull()
  })
})

describe('the time of day after a date', () => {
  it('keeps am and pm', () => {
    for (const [text, time] of [
      ['12 March 2026 3:30 PM', '15:30'],
      ['12 March 2026 at 3.30 p.m.', '15:30'],
      ['March 12, 2026 12:05 am', '00:05'],
      ['2026-03-12 12:05:00 PM', '12:05'],
      ['1.2.2026 9 pm', '21:00'],
      ['12 March 2026, 3:30 - 4:30 PM', '15:30'],
      ['12 March 2026, 11:30 to 1 PM', '11:30'],
      ['12 March 2026, 9:00 am - 5:00 pm', '09:00'],
    ])
      expect([text, parseDate(text)?.time]).toEqual([text, time])
  })

  it('reads a 24-hour time as before', () => {
    for (const [text, time] of [
      ['2026-03-12T15:30:00Z', '15:30'],
      ['12 March 2026 9:05', '09:05'],
      ['12 March 2026 15:30 PM', '15:30'],
      ['12 March 2026 9:30 a meeting', '09:30'],
      ['12 March 2026 in room 3', undefined],
    ])
      expect([text, parseDate(text as string)?.time]).toEqual([text, time])
  })
})

describe('titles and suffixes of a name', () => {
  const split = (name: string) => {
    const parts = splitPersonName(name)
    return parts && [parts.given, parts.family]
  }

  it('takes neither for a first or a last name', () => {
    for (const [name, given, family] of [
      ['John Smith Jr.', 'John', 'Smith'],
      ['John Smith, Jr.', 'John', 'Smith'],
      ['Smith, John Jr.', 'John', 'Smith'],
      ['John Smith III', 'John', 'Smith'],
      ['Jane Doe, PhD', 'Jane', 'Doe'],
      ['Jane Doe, Ph.D., MBA', 'Jane', 'Doe'],
      ['Jane Doe, M.D.', 'Jane', 'Doe'],
      ['Jane Doe MD', 'Jane', 'Doe'],
      ['Doe, Jane, PhD', 'Jane', 'Doe'],
      ['Dr. Jane Doe', 'Jane', 'Doe'],
      ['Prof. Dr. Ludwig van Beethoven', 'Ludwig', 'van Beethoven'],
      ['Mr John Smith', 'John', 'Smith'],
      ['Dr. Doe', '', 'Doe'],
    ])
      expect([name, split(name)]).toEqual([name, [given, family]])
  })

  it('keeps names that only look like one', () => {
    for (const [name, given, family] of [
      ['Doe, Jane', 'Jane', 'Doe'],
      ['Smith, J.D.', 'J.D.', 'Smith'],
      ['Rahman, Md', 'Md', 'Rahman'],
      ['Jack Ma', 'Jack', 'Ma'],
      ['YO YO MA', 'YO YO', 'MA'],
      ['Jane Q. Doe', 'Jane', 'Doe'],
    ])
      expect([name, split(name)]).toEqual([name, [given, family]])
    expect(split('Smith Jr.')).toBeUndefined()
    expect(split('Madonna')).toBeUndefined()
  })
})
