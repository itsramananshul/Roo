import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { executeTool } from './framework'
import { grep } from './grep'
import { searchPageLines } from './page-line-search'

const SENTENCE =
  'Our award winning kettle boils water quickly and quietly and comes with a two year warranty for every customer who orders from the online store today'
const SLOW_PATTERN = '(\\w+\\s?)+\\$\\d+'

function sessionWithText(text: string): BrowserSession {
  return {
    observe: () => ({ snapshot: async () => ({ text }) }),
    pages: { getInfo: () => ({ url: 'https://example.com' }) },
  } as unknown as BrowserSession
}

describe('grep with a pattern that is slow on ordinary text', () => {
  it('keeps the server running and does not claim "no matches"', async () => {
    let ticks = 0
    const timer = setInterval(() => ticks++, 10)
    const result = await executeTool(
      grep,
      { page: 1, pattern: SLOW_PATTERN },
      { session: sessionWithText(`${SENTENCE}. Now it costs $25`) },
    )
    clearInterval(timer)

    expect(ticks).toBeGreaterThan(0)
    expect(result.structuredContent).toMatchObject({
      count: 0,
      incomplete: true,
    })
    expect(JSON.stringify(result.content)).not.toContain('no matches')
  }, 20_000)

  it('keeps the matches it found and says that the rest is missing', async () => {
    const result = await executeTool(
      grep,
      { page: 1, pattern: SLOW_PATTERN },
      { session: sessionWithText(`costs $25\n${SENTENCE}`) },
    )

    expect(result.structuredContent).toMatchObject({
      count: 1,
      matches: ['costs $25'],
      incomplete: true,
    })
    expect(JSON.stringify(result.content)).toContain('incomplete')
  }, 20_000)
})

describe('searchPageLines', () => {
  it('ends a line that never finishes', async () => {
    const endless = 'a'.repeat(5_000)
    expect(
      await searchPageLines(/(.*)(.*)(.*)(.*)x/i, ['x', endless, 'x'], 50, {
        timeoutMs: 3_000,
      }),
    ).toEqual({ matches: ['x'], complete: false, total: 0 })
  }, 20_000)

  it('finds the first matches of an ordinary pattern', async () => {
    const lines = ['Price $5', 'Name', 'price $20', 'Price $7']
    expect(await searchPageLines(/price \$\d+/i, lines, 2)).toEqual({
      matches: ['Price $5', 'price $20'],
      complete: true,
      total: 3,
    })
    expect(await searchPageLines(/price/i, lines, 2)).toEqual({
      matches: ['Price $5', 'price $20'],
      complete: true,
      total: 3,
    })
  })
})
