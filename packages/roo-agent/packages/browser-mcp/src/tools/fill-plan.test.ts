import { describe, expect, it } from 'bun:test'
import { parseHTML } from 'linkedom'
import { readFormInPage } from './fill-form-page'
import {
  buildFillPlan,
  compareReadBack,
  type FormField,
  factsFromData,
} from './fill-plan'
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

  it('reads a long text back as right, and a cut one as wrong', () => {
    const long = 'word '.repeat(600).trim()
    const readBack = (held: string) => {
      const { document } = parseHTML(
        '<body><label for="m">Message</label><textarea id="m"></textarea></body>',
      )
      const read = new Function(
        'document',
        `return (${readFormInPage.toString()})({ maxFields: 9 })`,
      )
      const area = document.querySelector('textarea') as HTMLTextAreaElement
      const [empty] = read(document).fields
      const plan = buildFillPlan(
        [{ ...empty, id: 'f1' }],
        factsFromData({ message: long }),
      )
      area.value = held
      const [after] = read(document).fields
      return compareReadBack(plan.entries, [{ ...after, id: 'f1' }])[0].status
    }
    expect(readBack(long)).toBe('ok')
    expect(readBack(long.slice(0, 2500))).toBe('mismatch')
  })
})
