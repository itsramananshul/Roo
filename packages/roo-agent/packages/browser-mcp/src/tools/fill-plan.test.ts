import { describe, expect, it } from 'bun:test'
import type { FormField } from './fill-plan'
import { adaptTextValue } from './fill-values'

/** A visible, empty text field; tests override what matters to them. */
function field(overrides: Partial<FormField>): FormField {
  return {
    id: 'f1',
    kind: 'text',
    inputType: 'text',
    label: '',
    name: '',
    htmlId: '',
    placeholder: '',
    autocomplete: '',
    required: false,
    visible: true,
    disabled: false,
    readOnly: false,
    value: '',
    section: '',
    frame: 'main',
    ...overrides,
  }
}

describe('long texts', () => {
  const letter = 'Dear team,\r\n\r\nI am keen.\r\n\r\nAda'
  const box = field({ kind: 'textarea', inputType: 'textarea' })

  it('keeps the paragraphs in a text area, one line elsewhere', () => {
    expect(adaptTextValue(letter, 'message', box).value).toBe(
      'Dear team,\n\nI am keen.\n\nAda',
    )
    expect(adaptTextValue(letter, 'message', field({})).value).toBe(
      'Dear team, I am keen. Ada',
    )
  })
})
