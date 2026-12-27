import { describe, expect, it } from 'bun:test'
import type { FieldText } from '@roo/browser-core/core/input/field'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { hideValueInSnapshots } from '@roo/browser-core/core/snapshot/hidden-values'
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
      press: async () => {},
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

  it('fills ref and value when an empty fields list comes along', async () => {
    const filled: string[] = []
    const session = {
      ...mockSession(editor('hello')),
      input: () => ({
        fill: async (ref: string, value: string) => {
          filled.push(`${ref}=${value}`)
        },
        readField: async () => editor('hello'),
      }),
    } as unknown as BrowserSession
    const result = await executeTool(
      act,
      {
        page: 0,
        kind: 'fill',
        ref: 'e2',
        value: 'hello',
        fields: [],
        diff: 'none',
      },
      { session },
    )
    expect(filled).toEqual(['e2=hello'])
    expect(textOf(result)).toContain('Field e2')

    const nothing = await executeTool(
      act,
      { page: 0, kind: 'fill', fields: [], diff: 'none' },
      { session },
    )
    expect(nothing?.isError).toBe(true)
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

  it('does not ask to refill a field the page only formatted', async () => {
    const readback = async (value: string, held: string) =>
      textOf(
        await executeTool(
          act,
          { page: 0, kind: 'fill', ref: 'e9', value, diff: 'none' },
          {
            session: mockSession({
              kind: 'input',
              text: held,
              length: held.length,
              secret: false,
            }),
          },
        ),
      )
    const phone = await readback('5551234567', '(555) 123-4567')
    expect(phone).toContain('its own formatting')
    expect(phone).not.toContain('does not match')
    // A price a hundred times too high is not formatting.
    expect(await readback('12.50', '1250')).toContain('does not match')
    expect(await readback('-5', '5')).toContain('does not match')
  })

  it('compares sliders and dates by what they hold, not letter by letter', async () => {
    const readback = async (
      picker: 'whole' | 'part',
      held: string,
      value: string,
    ) =>
      textOf(
        await executeTool(
          act,
          { page: 0, kind: 'fill', ref: 'e9', value, diff: 'none' },
          {
            session: mockSession({
              kind: 'input',
              text: held,
              length: held.length,
              secret: false,
              picker,
            }),
          },
        ),
      )
    const complaint = /does not match|made of/
    expect(await readback('part', '2026-03-04', '2026')).not.toMatch(complaint)
    expect(await readback('whole', '#ff0000', '#FF0000')).not.toMatch(complaint)
    expect(await readback('whole', '5', '5.0')).not.toMatch(complaint)
    // A slider from 0 to 50: filling 55 again would not help.
    const clamped = await readback('whole', '50', '55')
    expect(clamped).toContain('made of "55"')
    expect(clamped).not.toContain('Fill it again')
    expect(await readback('part', '', '14')).toContain('every part')
    // A text field that became a date field afterwards and dropped the text.
    const dropped = await readback('whole', '', '4 March')
    expect(dropped).toContain('Fill it again')
    expect(dropped).not.toContain('slider')
  })

  it('does not ask to refill when only part of an editor is in view', async () => {
    const body = 'line one\nline two\nline three'
    const showing = await executeTool(
      act,
      { page: 0, kind: 'fill', ref: 'e9', value: body, diff: 'none' },
      {
        session: mockSession({
          ...editor('line one\nline two'),
          partial: true,
        }),
      },
    )
    expect(textOf(showing)).toContain('line one')
    expect(textOf(showing)).not.toContain('does not match')
    const wrong = await executeTool(
      act,
      { page: 0, kind: 'fill', ref: 'e9', value: body, diff: 'none' },
      { session: mockSession({ ...editor('something else'), partial: true }) },
    )
    expect(textOf(wrong)).toContain('does not match')
  })

  it('reports a mismatch when a partial editor shows nothing', async () => {
    const result = await executeTool(
      act,
      { page: 0, kind: 'fill', ref: 'e9', value: 'visible text', diff: 'none' },
      { session: mockSession({ ...editor(''), partial: true }) },
    )
    expect(textOf(result)).toContain('does not match')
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

  it('keeps a one-time code out of the press readback', async () => {
    hideValueInSnapshots('081804', 10_000)
    const result = await executeTool(
      act,
      { page: 0, kind: 'press', key: 'Enter', diff: 'none' },
      {
        session: mockSession({
          kind: 'input',
          text: '081804',
          length: 6,
          secret: false,
        }),
      },
    )
    const text = textOf(result)
    expect(text).not.toContain('081804')
    expect(text).toContain('6 characters')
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
  it('never quotes a one-time code', () => {
    hideValueInSnapshots('081804', 10_000)
    const line = formatFieldReadback('e1', {
      kind: 'input',
      text: '081804',
      length: 6,
      secret: false,
    })
    expect(line).not.toContain('081804')
    expect(line).toContain('6 characters')
    const spaced = formatFieldReadback(undefined, {
      kind: 'input',
      text: '081 804',
      length: 7,
      secret: false,
    })
    expect(spaced).not.toContain('081 804')
    expect(spaced).not.toContain('081804')
  })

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
