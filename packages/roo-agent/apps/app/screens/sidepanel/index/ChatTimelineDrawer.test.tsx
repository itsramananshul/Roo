import { describe, expect, it } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { TimelineRow } from './TimelineRow'

describe('TimelineRow', () => {
  it('shows a long failure reason in full on hover and lets it scroll', () => {
    const errorText = `navigate failed: ${'x'.repeat(600)}`
    const html = renderToStaticMarkup(
      createElement(TimelineRow, {
        entry: {
          toolCallId: 'call-1',
          toolName: 'navigate',
          argsSummary: '{"url":"https://a.test"}',
          status: 'error',
          errorText,
          images: [],
          cacheSteps: [],
        },
      }),
    )
    expect(html).toContain(`title="${errorText}"`)
    expect(html).not.toContain('line-clamp-3')
    expect(html).toContain('overflow-y-auto')
  })
})
