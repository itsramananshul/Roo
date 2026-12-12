import { describe, expect, it } from 'bun:test'
import { filterSettingsSections } from './settings-nav'

const sections = [
  {
    label: 'AI',
    items: [
      { name: 'Models & agents', to: '/ai', keywords: 'provider api key' },
      { name: 'Voice', to: '/voice', keywords: 'microphone' },
    ],
  },
  {
    label: 'Browser',
    items: [{ name: 'Appearance', to: '/look', keywords: 'theme dark' }],
  },
  { label: 'Empty', items: [] },
]

describe('filterSettingsSections', () => {
  it('keeps every non-empty section for an empty query', () => {
    expect(filterSettingsSections(sections, '  ').map((s) => s.label)).toEqual([
      'AI',
      'Browser',
    ])
  })

  it('matches names, keywords and section labels, case-insensitively', () => {
    expect(
      filterSettingsSections(sections, 'THEME')[0].items.map((i) => i.name),
    ).toEqual(['Appearance'])
    expect(
      filterSettingsSections(sections, 'api key')[0].items.map((i) => i.name),
    ).toEqual(['Models & agents'])
    expect(
      filterSettingsSections(sections, 'browser')[0].items.map((i) => i.name),
    ).toEqual(['Appearance'])
  })

  it('needs every word to match and drops sections with no matches', () => {
    expect(filterSettingsSections(sections, 'voice theme')).toEqual([])
    expect(filterSettingsSections(sections, 'mic').map((s) => s.label)).toEqual(
      ['AI'],
    )
  })
})
