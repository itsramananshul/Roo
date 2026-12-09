import { describe, expect, it } from 'bun:test'
import {
  isCapturableTab,
  isSitePaused,
  parseDomainLines,
  siteForUrl,
} from './browsing-memory.helpers'

describe('isCapturableTab', () => {
  it('reports ordinary web pages in normal windows', () => {
    expect(isCapturableTab({ url: 'https://example.com/a' })).toBe(true)
  })

  it.each([
    { url: 'https://example.com/', incognito: true },
    { url: 'chrome://settings' },
    { url: 'chrome-extension://id/app.html' },
    { url: 'about:blank' },
    { url: 'file:///tmp/a.html' },
    {},
  ])('never reports %o', (tab) => {
    expect(isCapturableTab(tab)).toBe(false)
  })

  it("skips Roo's own local server", () => {
    expect(
      isCapturableTab(
        { url: 'http://127.0.0.1:9100/remote' },
        'http://127.0.0.1:9100',
      ),
    ).toBe(false)
  })
})

describe('site helpers', () => {
  it('names the site without www and checks suffix pauses', () => {
    expect(siteForUrl('https://www.Example.com/x')).toBe('example.com')
    expect(siteForUrl('chrome://flags')).toBeNull()
    expect(isSitePaused('docs.example.com', ['example.com'])).toBe(true)
    expect(isSitePaused('notexample.com', ['example.com'])).toBe(false)
  })

  it('parses the exclusion textarea', () => {
    expect(parseDomainLines(' gov\nChase.com, gov\n\n')).toEqual([
      'gov',
      'chase.com',
    ])
  })
})
