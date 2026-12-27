import { describe, expect, it } from 'bun:test'
import { quotePageText } from './page-ui-notes'

describe('quotePageText', () => {
  it('does not split an emoji at the quote limit', () => {
    const quoted = quotePageText(`${'a'.repeat(299)}😀${'b'.repeat(50)}`)
    const text = JSON.parse(quoted) as string
    expect(new TextDecoder().decode(new TextEncoder().encode(text))).toBe(text)
    expect(quoted.endsWith('…"')).toBe(true)
  })
})
