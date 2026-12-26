import { describe, expect, it } from 'bun:test'
import { buildFillPlan, type FormField, factsFromData } from './fill-plan'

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

/** What each field gets, or undefined when it is left alone or unsure. */
function filled(data: unknown, ...fields: Array<Partial<FormField>>) {
  const plan = buildFillPlan(
    fields.map((item, index) => field({ id: `f${index + 1}`, ...item })),
    factsFromData(data),
  )
  return plan.entries.map((entry) =>
    entry.action !== 'skip' && entry.confidence >= 0.6
      ? entry.display
      : undefined,
  )
}

describe('boxes next to a phone number', () => {
  const phone = '+44 20 7946 0958'
  const tel = { inputType: 'tel' }

  it('keeps the whole number out of parts, fax and type', () => {
    const boxes: Array<Partial<FormField>> = [
      { ...tel, label: 'Area code', autocomplete: 'tel-area-code' },
      { ...tel, label: 'Phone', autocomplete: 'tel-country-code' },
      { ...tel, label: 'Phone', autocomplete: 'tel-local' },
      { ...tel, label: 'Country code' },
      { ...tel, label: 'Fax' },
      { ...tel, label: '', name: 'fax_number' },
      { ...tel, label: 'ZIP code' },
      { label: 'Phone extension' },
      { label: 'Fax number' },
      { label: 'Phone type' },
    ]
    expect(filled({ phone }, ...boxes)).toEqual(boxes.map(() => undefined))
  })

  it('still fills boxes for the whole number', () => {
    const boxes: Array<Partial<FormField>> = [
      { ...tel, label: 'Phone' },
      { ...tel, label: 'WhatsApp' },
      { ...tel, label: 'Mobile for the delivery address' },
      { label: 'Phone (with area code)' },
      { label: 'Phone incl. area code' },
      { label: 'Area code and phone number' },
      { label: 'Phone / Fax number' },
      { label: 'Phone & ext.' },
      { label: 'Number', autocomplete: 'tel-national' },
    ]
    expect(filled({ phone }, ...boxes)).toEqual(boxes.map(() => phone))
  })

  it('fills the parts that the data names', () => {
    expect(
      filled(
        { phone, fax: '020 1111', 'area code': '020', 'phone extension': '89' },
        { ...tel, label: 'Fax number' },
        { ...tel, label: 'Code', autocomplete: 'tel-area-code' },
        { label: 'Ext.' },
        { ...tel, label: 'Phone' },
      ),
    ).toEqual(['020 1111', '020', '89', phone])
  })

  it('still chooses the country in a list of calling codes', () => {
    const options = ['France (+33)', 'United Kingdom (+44)'].map((label) => ({
      value: label,
      label,
    }))
    const list = { kind: 'select' as const, inputType: '', options }
    expect(
      filled(
        { country: 'United Kingdom', phone },
        { ...list, label: 'Phone country code' },
        { ...list, label: 'Country code', autocomplete: 'tel-country-code' },
      ),
    ).toEqual([options[1].label, options[1].label])
  })

  it('leaves three boxes behind one label alone', () => {
    const box = { ...tel, label: 'Phone' }
    expect(filled({ phone }, box, box, box)).toEqual([
      undefined,
      undefined,
      undefined,
    ])
    expect(
      filled(
        { phone_1: '555', phone_2: '123', phone_3: '4567' },
        { ...box, name: 'phone_1' },
        { ...box, name: 'phone_2' },
        { ...box, name: 'phone_3' },
      ),
    ).toEqual(['555', '123', '4567'])
  })
})
