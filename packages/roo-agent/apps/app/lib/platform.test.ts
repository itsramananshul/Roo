import { describe, expect, it } from 'bun:test'
import { importHintBrowsers, thisComputer } from './platform'

describe('wording that depends on the computer', () => {
  it('keeps the Mac wording on a Mac', () => {
    expect(thisComputer(true)).toBe('this Mac')
    expect(importHintBrowsers(true)).toBe('Chrome, Edge or Safari')
  })

  it('does not say Mac or Safari on Windows', () => {
    expect(thisComputer(false)).toBe('this PC')
    expect(importHintBrowsers(false)).toBe('Chrome, Edge or Brave')
  })
})
