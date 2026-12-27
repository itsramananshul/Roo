import { describe, expect, it } from 'bun:test'
import { quotePageText } from './page-ui-notes'

describe('quotePageText', () => {
  it('does not split an emoji at the quote limit', () => {
    const quoted = quotePageText(`${'a'.repeat(299)}😀${'b'.repeat(50)}`)
    expect(JSON.parse(quoted).isWellFormed()).toBe(true)
    expect(quoted.endsWith('…"')).toBe(true)
  })
})
