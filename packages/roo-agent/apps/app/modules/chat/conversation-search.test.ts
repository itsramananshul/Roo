import { describe, expect, it } from 'bun:test'
import {
  MAX_SEARCH_QUERY_CHARS,
  searchQueryForServer,
} from './conversation-search.hooks'

describe('searchQueryForServer', () => {
  it('clamps an over-long query to the server limit', () => {
    const query = searchQueryForServer(`  ${'flight '.repeat(100)}  `)
    expect(query.length).toBeLessThanOrEqual(MAX_SEARCH_QUERY_CHARS)
    expect(query.startsWith('flight flight')).toBe(true)
  })

  it('never splits a surrogate pair', () => {
    const query = searchQueryForServer(`${'a'.repeat(199)}😀😀`)
    expect(query).toBe('a'.repeat(199))
  })

  it('leaves a normal query as typed, trimmed', () => {
    expect(searchQueryForServer('  lisbon  ')).toBe('lisbon')
  })
})
