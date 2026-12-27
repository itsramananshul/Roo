import { expect, it, mock } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

mock.module('@/components/ui/MarkdownEditor', () => ({
  MarkdownEditor: () => createElement('div'),
}))
mock.module('../index/NewTabBranding', () => ({
  NewTabBranding: () => null,
}))
mock.module('@/lib/personalization/personalizationStorage', () => ({
  usePersonalization: () => ({
    personalization: '',
    setPersonalization: () => {},
  }),
}))

const { Personalize } = await import('./Personalize')

it('says the text is sent to the chosen AI provider', () => {
  const html = renderToStaticMarkup(createElement(Personalize))
  expect(html).not.toContain('never leaves your device')
  expect(html).toContain('sent to the AI provider you choose')
})
