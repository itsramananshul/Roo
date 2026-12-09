import { describe, expect, it } from 'bun:test'
import { selectRefusal } from './act'
import {
  checkSelectValue,
  matchOption,
  resolveChoice,
  type SelectChoice,
} from './select-widget'

const COUNTRIES: SelectChoice[] = [
  { label: 'Canada', value: 'ca' },
  { label: 'United States', value: 'us' },
  { label: 'United Kingdom', value: 'gb' },
  { label: 'North Korea', value: 'kp', disabled: true },
]

describe('matchOption', () => {
  it('matches an exact value or label first', () => {
    expect(matchOption(COUNTRIES, 'us')).toEqual({ kind: 'match', index: 1 })
    expect(matchOption(COUNTRIES, 'Canada')).toEqual({
      kind: 'match',
      index: 0,
    })
  })

  it('then a label that differs only in case or spacing', () => {
    expect(matchOption(COUNTRIES, '  united   kingdom ')).toEqual({
      kind: 'match',
      index: 2,
    })
  })

  it('then a unique partial label', () => {
    expect(matchOption(COUNTRIES, 'States')).toEqual({
      kind: 'match',
      index: 1,
    })
  })

  it('reports several partial matches as ambiguous', () => {
    expect(matchOption(COUNTRIES, 'United')).toEqual({
      kind: 'ambiguous',
      indexes: [1, 2],
    })
  })

  it('treats a repeated identical label as one choice', () => {
    expect(
      matchOption(
        [{ label: 'Red' }, { label: 'Red' }, { label: 'Blue' }],
        'red',
      ),
    ).toEqual({ kind: 'match', index: 0 })
  })
})

describe('typed refusals', () => {
  it('option_not_found lists what is available', () => {
    const outcome = resolveChoice(COUNTRIES, 'Mexico')
    expect(outcome).toMatchObject({
      ok: false,
      code: 'option_not_found',
      options: ['Canada', 'United States', 'United Kingdom', 'North Korea'],
    })
  })

  it('ambiguous lists the matches', () => {
    expect(resolveChoice(COUNTRIES, 'United')).toMatchObject({
      ok: false,
      code: 'ambiguous',
      matches: ['United States', 'United Kingdom'],
    })
  })

  it('not_editable for a disabled option', () => {
    expect(resolveChoice(COUNTRIES, 'North Korea')).toMatchObject({
      ok: false,
      code: 'not_editable',
    })
  })

  it('malformed_value for an empty or multi-line value', () => {
    expect(checkSelectValue('   ')).toMatchObject({ code: 'malformed_value' })
    expect(checkSelectValue('a\nb')).toMatchObject({ code: 'malformed_value' })
    expect(checkSelectValue('Canada')).toBeNull()
  })

  it('renders as an error result with the code first and in structured content', () => {
    const outcome = resolveChoice(COUNTRIES, 'Mexico')
    if (!('ok' in outcome) || outcome.ok) throw new Error('expected a refusal')
    const result = selectRefusal(outcome)
    expect(result.isError).toBe(true)
    const text = (result.content[0] as { text: string }).text
    expect(text.startsWith('option_not_found:')).toBe(true)
    expect(text).toContain('"United Kingdom"')
    expect(result.structuredContent).toMatchObject({
      code: 'option_not_found',
      options: expect.arrayContaining(['Canada']),
    })
  })
})
