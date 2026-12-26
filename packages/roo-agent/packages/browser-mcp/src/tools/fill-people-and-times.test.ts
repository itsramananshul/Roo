import { describe, expect, it } from 'bun:test'
import { parseHTML } from 'linkedom'
import { FIND_OPTION_SOURCE } from './fill-form-page'
import { matchOption } from './fill-values'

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
