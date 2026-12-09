import { describe, expect, it } from 'bun:test'
import {
  capText,
  diffStats,
  hashText,
  normalizeText,
  unifiedLineDiff,
} from '../../../src/lib/watches/text-diff'

describe('normalizeText', () => {
  it('drops blank lines and collapses whitespace', () => {
    expect(normalizeText('  a   b \r\n\n\t c d  \n')).toBe('a b\nc d')
  })
})

describe('hashText', () => {
  it('is stable and content-sensitive', () => {
    expect(hashText('x')).toBe(hashText('x'))
    expect(hashText('x')).not.toBe(hashText('y'))
    expect(hashText('x')).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('capText', () => {
  it('marks truncation', () => {
    expect(capText('abcdef', 3)).toBe('abc\n… [truncated]')
    expect(capText('abc', 3)).toBe('abc')
  })
})

describe('unifiedLineDiff', () => {
  it('is empty for identical text', () => {
    expect(unifiedLineDiff('a\nb', 'a\nb')).toBe('')
  })

  it('shows a changed line with context and a hunk header', () => {
    const before = ['1', '2', '3', '4', '5', '6', '7', '8', '9'].join('\n')
    const after = ['1', '2', '3', '4', 'FIVE', '6', '7', '8', '9'].join('\n')
    expect(unifiedLineDiff(before, after)).toBe(
      [
        '--- previous',
        '+++ current',
        '@@ -2,7 +2,7 @@',
        ' 2',
        ' 3',
        ' 4',
        '-5',
        '+FIVE',
        ' 6',
        ' 7',
        ' 8',
      ].join('\n'),
    )
  })

  it('handles pure additions and removals', () => {
    expect(unifiedLineDiff('', 'a\nb')).toContain('+a\n+b')
    expect(unifiedLineDiff('a\nb', '')).toContain('-a\n-b')
    expect(diffStats(unifiedLineDiff('a\nb\nc', 'a\nc\nd'))).toEqual({
      added: 1,
      removed: 1,
    })
  })

  it('splits distant changes into separate hunks', () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`)
    const changed = [...lines]
    changed[2] = 'changed 2'
    changed[25] = 'changed 25'
    const diff = unifiedLineDiff(lines.join('\n'), changed.join('\n'))
    expect(diff.match(/^@@/gm)?.length).toBe(2)
  })

  it('caps output size on a line boundary', () => {
    const before = Array.from({ length: 2000 }, (_, i) => `old ${i}`).join('\n')
    const after = Array.from({ length: 2000 }, (_, i) => `new ${i}`).join('\n')
    const diff = unifiedLineDiff(before, after, { maxChars: 500 })
    expect(diff.length).toBeLessThan(600)
    expect(diff.endsWith('… [diff truncated]')).toBe(true)
  })

  it('stays correct for inputs past the LCS bound', () => {
    const before = Array.from({ length: 3000 }, (_, i) => `a${i}`).join('\n')
    const after = Array.from({ length: 3000 }, (_, i) => `b${i}`).join('\n')
    const stats = diffStats(
      unifiedLineDiff(before, after, { maxChars: Number.MAX_SAFE_INTEGER }),
    )
    expect(stats).toEqual({ added: 3000, removed: 3000 })
  })
})
