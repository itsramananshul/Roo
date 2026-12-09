import { describe, expect, it } from 'bun:test'
import {
  computeRunDiff,
  runResultText,
} from '../../../src/lib/schedules/run-diff'

describe('run diffs', () => {
  it('prefers the final result over the full text', () => {
    expect(runResultText({ finalResult: ' answer ', result: 'log' })).toBe(
      'answer',
    )
    expect(runResultText({ finalResult: '', result: 'log' })).toBe('log')
    expect(runResultText({})).toBeNull()
  })

  it('is null without a baseline and empty when unchanged', () => {
    expect(computeRunDiff(null, { result: 'x' })).toBeNull()
    expect(computeRunDiff({ result: 'a  b' }, { result: 'a b' })).toBe('')
  })

  it('labels the sides', () => {
    const diff = computeRunDiff({ result: 'a' }, { result: 'b' })
    expect(diff?.split('\n').slice(0, 2)).toEqual([
      '--- previous run',
      '+++ this run',
    ])
  })
})
