import { describe, expect, it, mock } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { filterSettingsSections } from './settings-nav'

// Both read extension storage as they load.
mock.module('@/components/elements/theme-toggle', () => ({
  ThemeToggle: () => null,
}))
mock.module('@/modules/browser/capabilities.hooks', () => ({
  useCapabilities: () => ({ supports: () => true }),
}))

const { SettingsSidebar, settingsSections } = await import('./SettingsSidebar')

describe('the features page in the settings menu', () => {
  it('is called "What Roo can do" and keeps its address', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <SettingsSidebar />
      </MemoryRouter>,
    )
    expect(html).toMatch(/href="\/features"(?:(?!<\/a>).)*What Roo can do/)
    expect(html).not.toContain('Labs')
  })

  it.each(['what roo can do', 'labs', 'Labs', 'features'])(
    'is found by searching for "%s"',
    (query) => {
      const found = filterSettingsSections(settingsSections, query).flatMap(
        (section) => section.items.map((item) => item.to),
      )
      expect(found).toEqual(['/features'])
    },
  )
})

describe('the AI chats page in the settings menu', () => {
  it('is called AI chats and is not found by “council”', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <SettingsSidebar />
      </MemoryRouter>,
    )
    expect(html).toMatch(/href="\/settings\/chat"(?:(?!<\/a>).)*AI chats/)
    expect(html).not.toContain('Council')
    expect(filterSettingsSections(settingsSections, 'council')).toEqual([])
  })
})

describe('the personalize page in the settings menu', () => {
  it('can be opened from Settings and found by searching', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <SettingsSidebar />
      </MemoryRouter>,
    )
    expect(html).toMatch(/href="\/home\/personalize"(?:(?!<\/a>).)*Personalize/)
    const found = filterSettingsSections(
      settingsSections,
      'personalize',
    ).flatMap((section) => section.items.map((item) => item.to))
    expect(found).toContain('/home/personalize')
  })
})
