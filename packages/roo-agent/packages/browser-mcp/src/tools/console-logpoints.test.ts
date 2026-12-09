import { describe, expect, it } from 'bun:test'
import {
  decodeVlq,
  fileMatches,
  generatedPositions,
  logpointCondition,
} from './console-logpoints'

describe('console logpoints', () => {
  it('logs and never pauses', () => {
    const condition = logpointCondition('lp1', 'a, b.c')
    expect(condition).toBe('(console.log("[logpoint lp1]", a, b.c), false)')
    // The condition is a valid expression that evaluates to false.
    const a = 1
    const b = { c: 2 }
    const logs: unknown[][] = []
    const fakeConsole = { log: (...args: unknown[]) => logs.push(args) }
    const run = new Function('console', 'a', 'b', `return ${condition}`)
    expect(run(fakeConsole, a, b)).toBe(false)
    expect(logs).toEqual([['[logpoint lp1]', 1, 2]])
  })

  it('decodes base64 VLQ segments', () => {
    expect(decodeVlq('AAAA')).toEqual([0, 0, 0, 0])
    expect(decodeVlq('SAAS')).toEqual([9, 0, 0, 9])
    expect(decodeVlq('D')).toEqual([-1])
    expect(decodeVlq('gB')).toEqual([16])
  })

  it('maps an original line to generated positions', () => {
    // gen line 0: col 0 -> src0 line0 col0; col 9 -> src0 line0 col9
    // gen line 1: col 2 -> src0 line1 col0; col 4 -> src1 line1 col0
    const map = {
      sources: ['src/a.ts', 'src/b.ts'],
      mappings: 'AAAA,SAAS;EACT,ECAA',
    }
    expect(generatedPositions(map, (s) => fileMatches(s, 'a.ts'), 1)).toEqual([
      { line: 1, column: 2 },
    ])
    expect(
      generatedPositions(map, (s) => fileMatches(s, 'src/b.ts'), 1),
    ).toEqual([{ line: 1, column: 4 }])
    expect(generatedPositions(map, (s) => fileMatches(s, 'c.ts'), 0)).toEqual(
      [],
    )
  })

  it('matches files by path suffix, ignoring query and webpack prefix', () => {
    expect(fileMatches('https://x.test/static/app.js?v=3', 'app.js')).toBe(true)
    expect(fileMatches('webpack://site/./src/cart.ts', 'src/cart.ts')).toBe(
      true,
    )
    expect(fileMatches('webpack://site/src/cart.ts', './src/cart.ts')).toBe(
      true,
    )
    expect(fileMatches('https://x.test/vendor.js', 'app.js')).toBe(false)
  })
})
