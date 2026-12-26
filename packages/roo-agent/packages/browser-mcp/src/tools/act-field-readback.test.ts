import { describe, expect, it } from 'bun:test'
import type { FieldText } from '@roo/browser-core/core/input/field'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { act } from './act'
import { formatFieldReadback, READBACK_MAX_CHARS } from './act-field-readback'
import { executeTool } from './framework'

function editor(text: string): FieldText {
  return { kind: 'contenteditable', text, length: text.length, secret: false }
}

// act fill/type against a field that ends up holding `after`.
function mockSession(after: FieldText | null): BrowserSession {
  return {
    input: () => ({
      fill: async () => {},
      type: async () => {},
      readField: async () => after,
      readFocusedField: async () => after,
    }),
    observe: () => ({ diff: async () => ({ changed: false, text: '' }) }),
    pages: { getInfo: () => ({ url: 'https://example.com/compose' }) },
  } as unknown as BrowserSession
}

function textOf(result: { content?: unknown } | undefined): string {
  const content = (result?.content ?? []) as { type: string; text?: string }[]
  return content.map((item) => item.text ?? '').join('\n')
}

describe('act text-entry readback', () => {
  it('quotes the filled field so a duplicate is visible at once', async () => {
    const body = 'Line one.\nClosing line.'
    const result = await executeTool(
      act,
      { page: 0, kind: 'fill', ref: 'e9', value: body, diff: 'none' },
      { session: mockSession(editor(`${body}\nClosing line.`)) },
    )
    const text = textOf(result)
    expect(text).toContain('ok (fill)')
    expect(text).toContain('Field e9 (contenteditable) now contains')
    expect(text).toContain('Closing line.\nClosing line.')
    expect(text).toContain('does not match')
  })

  it('reports no mismatch when the field holds the filled value', async () => {
    const result = await executeTool(
      act,
      { page: 0, kind: 'fill', ref: 'e9', value: 'Hello\nWorld', diff: 'none' },
      // Editors re-render whitespace; that is not a mismatch.
      { session: mockSession(editor('Hello\n\nWorld\n')) },
    )
    const text = textOf(result)
    expect(text).toContain('Field e9')
    expect(text).not.toContain('does not match')
  })

  it('does not ask to refill after adding text with clear:false', async () => {
    const result = await executeTool(
      act,
      {
        page: 0,
        kind: 'fill',
        ref: 'e9',
        value: 'big ',
        clear: false,
        diff: 'none',
      },
      { session: mockSession(editor('hello big world')) },
    )
    const text = textOf(result)
    expect(text).toContain('hello big world')
    expect(text).not.toContain('does not match')
  })

  it('reads back the focused field after type', async () => {
    const result = await executeTool(
      act,
      { page: 0, kind: 'type', text: 'abc', diff: 'none' },
      { session: mockSession(editor('xxabc')) },
    )
    expect(textOf(result)).toContain(
      'Focused field (contenteditable) now contains 5 characters',
    )
  })

  it('adds nothing when focus is in no text field', async () => {
    const result = await executeTool(
      act,
      { page: 0, kind: 'type', text: 'abc', diff: 'none' },
      { session: mockSession(null) },
    )
    expect(textOf(result).trim()).toBe('ok (type)')
  })
})

describe('formatFieldReadback', () => {
  it('never quotes a password', () => {
    const line = formatFieldReadback(
      'e2',
      { kind: 'input', text: '', length: 12, secret: true },
      'hunter2hunter',
    )
    expect(line).toBe('Field e2 (password) now holds 12 characters.')
  })

  it('keeps the head and tail of long text', () => {
    const long = `HEAD${'x'.repeat(READBACK_MAX_CHARS * 2)}TAIL`
    const line = formatFieldReadback('e3', editor(long))
    expect(line).toContain('HEAD')
    expect(line).toContain('TAIL')
    expect(line).toContain('characters omitted')
    expect(line.length).toBeLessThan(READBACK_MAX_CHARS + 200)
  })
})
