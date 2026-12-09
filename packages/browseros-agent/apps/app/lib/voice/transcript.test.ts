import { describe, expect, it } from 'bun:test'
import { formatElapsed, insertTranscript } from './transcript'

describe('insertTranscript', () => {
  it('fills an empty composer', () => {
    expect(insertTranscript('', '  hello   world ')).toEqual({
      value: 'hello world',
      caret: 11,
    })
  })

  it('appends with one space when there is no caret', () => {
    expect(insertTranscript('Summarize', 'this page').value).toBe(
      'Summarize this page',
    )
    expect(insertTranscript('Summarize ', 'this page').value).toBe(
      'Summarize this page',
    )
    expect(insertTranscript('Line one\n', 'two').value).toBe('Line one\ntwo')
  })

  it('inserts at the caret with spaces on both sides', () => {
    const result = insertTranscript('open tab', 'the second', {
      start: 5,
      end: 5,
    })
    expect(result.value).toBe('open the second tab')
    expect(result.caret).toBe('open the second'.length)
  })

  it('replaces a selection', () => {
    expect(
      insertTranscript('open the first tab', 'second', { start: 9, end: 14 })
        .value,
    ).toBe('open the second tab')
  })

  it('adds no space before closing punctuation', () => {
    expect(
      insertTranscript('Hello, how are you?', 'my friend', {
        start: 5,
        end: 5,
      }).value,
    ).toBe('Hello my friend, how are you?')
  })

  it('leaves the text alone for an empty transcript', () => {
    expect(insertTranscript('keep', '   ', { start: 2, end: 2 })).toEqual({
      value: 'keep',
      caret: 2,
    })
  })

  it('clamps a stale caret', () => {
    expect(insertTranscript('abc', 'd', { start: 99, end: 120 }).value).toBe(
      'abc d',
    )
  })
})

describe('formatElapsed', () => {
  it('formats m:ss', () => {
    expect(formatElapsed(0)).toBe('0:00')
    expect(formatElapsed(7_900)).toBe('0:07')
    expect(formatElapsed(65_000)).toBe('1:05')
  })
})
