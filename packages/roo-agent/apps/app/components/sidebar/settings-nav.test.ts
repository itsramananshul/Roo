import { describe, expect, it, mock } from 'bun:test'
import { filterSettingsSections } from './settings-nav'

// Both read extension storage as they load; only the page list is needed here.
mock.module('@/components/elements/theme-toggle', () => ({
  ThemeToggle: () => null,
}))
mock.module('@/modules/browser/capabilities.hooks', () => ({
  useCapabilities: () => ({ supports: () => true }),
}))

const { settingsSections } = await import('./SettingsSidebar')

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

// "dark mode" found nothing, though Appearance has a heading with those words.
describe('the settings pages', () => {
  const pages = (query: string) =>
    filterSettingsSections(settingsSections, query).flatMap((section) =>
      section.items.map((item) => item.name),
    )

  it.each([
    ['dark mode', 'Appearance'],
    ['vertical tabs', 'Appearance'],
    ['toolbar button', 'Appearance'],
    ['hold-to-talk shortcut', 'Voice'],
    ['browsing memory', 'Memory'],
    ['two-factor codes', 'Memory'],
    ['pairing code', 'Phone control'],
    ['server port', 'Roo as MCP server'],
    ['record', 'Playbooks'],
    ['safari', 'Import'],
  ])('finds “%s” by the words on the page', (query, page) => {
    expect(pages(query)).toContain(page)
  })
})
