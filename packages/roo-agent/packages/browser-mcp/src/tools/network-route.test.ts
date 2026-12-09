import { describe, expect, it } from 'bun:test'
import {
  fetchPatterns,
  globToRegExp,
  matchRoute,
  mergeRequestHeaders,
  type NetworkRoute,
  stubHeaders,
} from './network-route'
import { replayableHeaders } from './page-request'

function route(partial: Partial<NetworkRoute>): NetworkRoute {
  return {
    id: 'r1',
    urlPattern: '*',
    effect: 'block',
    hits: 0,
    ...partial,
  }
}

describe('network routes', () => {
  it('matches globs the way Fetch patterns do', () => {
    const re = globToRegExp('*://*.example.com/api/*')
    expect(re.test('https://www.example.com/api/items?x=1')).toBe(true)
    expect(re.test('https://example.org/api/items')).toBe(false)
    expect(globToRegExp('https://a.test/v?').test('https://a.test/v1')).toBe(
      true,
    )
  })

  it('picks the first route whose filters apply', () => {
    const routes = [
      route({ id: 'a', urlPattern: '*/api/*', method: 'POST' }),
      route({ id: 'b', urlPattern: '*/api/*', resourceType: 'Fetch' }),
    ]
    expect(
      matchRoute(routes, {
        url: 'https://x.test/api/1',
        method: 'GET',
        resourceType: 'Fetch',
      })?.id,
    ).toBe('b')
    expect(
      matchRoute(routes, {
        url: 'https://x.test/api/1',
        method: 'post',
        resourceType: 'XHR',
      })?.id,
    ).toBe('a')
    expect(
      matchRoute(routes, {
        url: 'https://x.test/other',
        method: 'GET',
        resourceType: 'Fetch',
      }),
    ).toBeUndefined()
  })

  it('sets and removes request headers case-insensitively', () => {
    expect(
      mergeRequestHeaders(
        { Accept: 'text/html', 'X-Debug': '1' },
        { accept: 'application/json', 'x-debug': '', 'X-New': 'y' },
      ),
    ).toEqual([
      { name: 'accept', value: 'application/json' },
      { name: 'X-New', value: 'y' },
    ])
  })

  it('gives stubs a content type and dedupes Fetch patterns', () => {
    expect(stubHeaders(route({ effect: 'fulfill', body: '{"a":1}' }))).toEqual([
      { name: 'Content-Type', value: 'application/json' },
    ])
    expect(
      fetchPatterns([
        route({ urlPattern: '*a*' }),
        route({ urlPattern: '*a*', method: 'GET' }),
        route({ urlPattern: '*b*' }),
      ]),
    ).toEqual([
      { urlPattern: '*a*', requestStage: 'Request' },
      { urlPattern: '*b*', requestStage: 'Request' },
    ])
  })

  it('never replays credential or browser-owned headers', () => {
    expect(
      replayableHeaders({
        Cookie: 'sid=1',
        Authorization: '[redacted]',
        'Sec-Fetch-Mode': 'cors',
        ':authority': 'x',
        'Content-Type': 'application/json',
        'X-CSRF-Token': 'abc',
      }),
    ).toEqual({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'abc' })
  })
})
