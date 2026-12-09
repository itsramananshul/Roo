import { describe, expect, it } from 'bun:test'
import { diffBody, summarizeDiff } from './watches.helpers'

const DIFF = [
  '--- previous',
  '+++ current',
  '@@ -1,2 +1,2 @@',
  ' Plan A',
  '--- old divider',
  '+Price: $12',
].join('\n')

describe('watch diff helpers', () => {
  it('drops only the leading file headers', () => {
    expect(diffBody(DIFF)).toEqual([
      '@@ -1,2 +1,2 @@',
      ' Plan A',
      '--- old divider',
      '+Price: $12',
    ])
  })

  it('summarizes added lines', () => {
    expect(summarizeDiff(DIFF)).toBe('Price: $12')
    expect(summarizeDiff(null)).toBe('The page content changed.')
    expect(summarizeDiff('--- a\n+++ b\n@@ -1 +0,0 @@\n-gone')).toBe(
      'Some content was removed.',
    )
  })
})
