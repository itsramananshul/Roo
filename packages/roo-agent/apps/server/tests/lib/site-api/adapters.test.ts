import { describe, expect, it } from 'bun:test'
import {
  buildRequest,
  type CapturedRequest,
  describeShape,
  discoverEndpoints,
  inferShape,
  looksLikeId,
  type SiteApiAdapter,
  sameSite,
  shapeDrift,
  suggestName,
  templateUrl,
} from '../../../src/lib/site-api/adapters'

describe('templateUrl', () => {
  it('turns id-like path segments and query keys into parameters', () => {
    const { urlTemplate, params } = templateUrl(
      'https://api.example.com/v2/repos/12345/issues/7f3a9c2e-1b2d-4c5e-8f90-123456789abc?state=open&page=2',
    )
    expect(urlTemplate).toBe(
      'https://api.example.com/v2/repos/{repo_id}/issues/{issue_id}',
    )
    expect(params).toEqual([
      {
        name: 'repo_id',
        in: 'path',
        type: 'number',
        required: true,
        example: '12345',
      },
      {
        name: 'issue_id',
        in: 'path',
        type: 'string',
        required: true,
        example: '7f3a9c2e-1b2d-4c5e-8f90-123456789abc',
      },
      {
        name: 'state',
        in: 'query',
        type: 'string',
        required: false,
        example: 'open',
      },
      {
        name: 'page',
        in: 'query',
        type: 'number',
        required: false,
        example: '2',
      },
    ])
  })

  it('keeps words and short slugs literal', () => {
    expect(looksLikeId('settings')).toBe(false)
    expect(looksLikeId('v2')).toBe(false)
    expect(looksLikeId('42')).toBe(true)
    expect(templateUrl('https://example.com/api/me').urlTemplate).toBe(
      'https://example.com/api/me',
    )
  })
})

describe('discoverEndpoints', () => {
  const request = (
    id: string,
    url: string,
    extra: Partial<CapturedRequest> = {},
  ): CapturedRequest => ({
    requestId: id,
    url,
    method: 'GET',
    type: 'Fetch',
    status: 200,
    mimeType: 'application/json',
    ...extra,
  })

  it('groups same-site JSON calls by template, most frequent first', () => {
    const candidates = discoverEndpoints(
      [
        request('1', 'https://example.com/api/items/1'),
        request('2', 'https://example.com/api/items/2'),
        request('3', 'https://api.example.com/v1/me'),
        request('4', 'https://cdn.other.test/x.json'),
        request('5', 'https://example.com/app.js', {
          mimeType: 'text/javascript',
          type: 'Script',
        }),
        request('6', 'https://example.com/page', { mimeType: 'text/html' }),
        request('7', 'https://example.com/api/search', {
          method: 'POST',
          mimeType: 'application/json',
          postData: '{"q":"x"}',
        }),
      ],
      'example.com',
    )
    expect(
      candidates.map(
        (c) => `${c.index} ${c.method} ${c.urlTemplate} ${c.count}`,
      ),
    ).toEqual([
      '1 GET https://example.com/api/items/{item_id} 2',
      '2 GET https://api.example.com/v1/me 1',
      '3 POST https://example.com/api/search 1',
    ])
    expect(candidates[0]?.suggestedName).toBe('get_items')
    expect(candidates[2]?.hasBody).toBe(true)
  })
})

describe('shapes', () => {
  const value = {
    items: [
      { id: 1, name: 'a' },
      { id: 2, name: null, tag: 'x' },
    ],
    total: 2,
  }

  it('infers and describes a response shape', () => {
    const shape = inferShape(value)
    expect(describeShape(shape)).toBe(
      '{ items: [{ id: number, name: string, tag: string }], total: number }',
    )
  })

  it('reports drift from the saved shape', () => {
    const shape = inferShape(value)
    expect(shapeDrift(shape, value)).toEqual([])
    expect(shapeDrift(shape, { results: [] })).toEqual([
      'missing keys: items, total',
    ])
    expect(shapeDrift(shape, [1, 2])).toEqual(['expected object, got array'])
  })
})

describe('buildRequest', () => {
  const adapter: SiteApiAdapter = {
    name: 'get_issue',
    method: 'GET',
    urlTemplate: 'https://example.com/api/repos/{repo_id}/issues',
    params: [
      { name: 'repo_id', in: 'path', type: 'number', required: true },
      { name: 'state', in: 'query', type: 'string', required: false },
    ],
    hasBody: false,
    createdAt: 0,
  }

  it('fills path and query parameters', () => {
    expect(buildRequest(adapter, { repo_id: 5, state: 'open closed' })).toEqual(
      {
        url: 'https://example.com/api/repos/5/issues?state=open+closed',
        method: 'GET',
      },
    )
    expect(buildRequest(adapter, { repo_id: 'a/b' }).url).toBe(
      'https://example.com/api/repos/a%2Fb/issues',
    )
  })

  it('refuses missing required parameters', () => {
    expect(() => buildRequest(adapter, {})).toThrow(
      'missing parameter "repo_id"',
    )
  })

  it('sends a JSON body only for body adapters', () => {
    const post = { ...adapter, method: 'POST', hasBody: true }
    expect(buildRequest(post, { repo_id: 1, body: { a: 1 } }).body).toBe(
      '{"a":1}',
    )
    expect(
      buildRequest(adapter, { repo_id: 1, body: { a: 1 } }).body,
    ).toBeUndefined()
  })
})

describe('names and sites', () => {
  it('suggests readable names', () => {
    expect(
      suggestName('GET', 'https://x.com/api/v1/users/{user_id}/orders'),
    ).toBe('get_users_orders')
    expect(suggestName('POST', 'https://x.com/graphql')).toBe('post')
  })

  it('matches subdomains of the same site only', () => {
    expect(sameSite('example.com', 'api.example.com')).toBe(true)
    expect(sameSite('example.com', 'www.example.com')).toBe(true)
    expect(sameSite('example.com', 'example.com.evil.test')).toBe(false)
  })
})
