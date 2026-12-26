import { describe, expect, it } from 'bun:test'
import { parseHTML } from 'linkedom'
import { isSensitiveLabel, normalizeLabel } from './fill-concepts'
import { FIND_OPTION_SOURCE, readFormInPage } from './fill-form-page'
import {
  buildFillPlan,
  compareReadBack,
  type FormField,
  factsFromData,
  fieldConcept,
} from './fill-plan'
import { adaptTextValue, matchOption } from './fill-values'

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

const choices = (...labels: string[]) =>
  labels.map((label) => ({ value: label, label }))

/** Label of the option picked for `raw`, or undefined. */
const picked = (raw: string, ...labels: string[]) =>
  matchOption(raw, choices(...labels), undefined)?.option.label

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

describe('choosing an option', () => {
  /** Clicked in a dropdown that lists its options once opened. */
  const clicked = (text: string, ...labels: string[]) => {
    const { document } = parseHTML(
      `<button id="b"></button>${labels.map((label) => `<div role="option">${label.replace('<', '&lt;')}</div>`).join('')}`,
    )
    // The source the page runs, without this module around it.
    const find = new Function(`return (${FIND_OPTION_SOURCE})`)()
    return find.call(document.querySelector('#b'), text)?.textContent
  }
  /** Status of a custom dropdown asked for `wanted` that now shows `shown`. */
  const readBack = (wanted: string, shown: string) => {
    const box = field({ kind: 'custom-select', label: 'Choice' })
    const plan = buildFillPlan([box], factsFromData({ choice: wanted }))
    return compareReadBack(plan.entries, [{ ...box, value: shown }])[0].status
  }

  it('takes the option with the same sign', () => {
    expect(picked('AB+', 'AB-', 'AB+')).toBe('AB+')
    expect(picked('AB−', 'AB+', 'AB-')).toBe('AB-')
    expect(picked('C++', 'C', 'C#', 'C++')).toBe('C++')
    expect(picked('<5', '>5', '<5')).toBe('<5')
    expect(picked('$100', '€100', '$100')).toBe('$100')
    expect(picked('東京', '大阪', '東京')).toBe('東京')
    expect(picked('Phd', 'Master', 'Ph.D.', 'PhD')).toBe('PhD')
  })

  it('takes none when only another sign is offered', () => {
    for (const [raw, ...labels] of [
      ['AB+', 'AB-', 'A+'],
      ['C', 'C++', 'Java'],
      ['C', 'C#', 'Java'],
      ['B', 'B+', 'A+'],
      ['A', 'A-', 'B-'],
      ['A', 'A*', 'B'],
      ['$100', '€100', '€200'],
    ]) {
      expect([raw, picked(raw, ...labels)]).toEqual([raw, undefined])
      expect([raw, clicked(raw, ...labels)]).toEqual([raw, undefined])
      expect([raw, readBack(raw, labels[0])]).toEqual([raw, 'mismatch'])
    }
  })

  it('takes 10 for 10, not a number that starts the same', () => {
    for (const [raw, ...labels] of [
      ['10', '100', '200'],
      ['10', '100 people', '1'],
      ['10', '10,000 people', '5'],
      ['10', '10-20 people', '30-40 people'],
      ['10', '10 to 20', '30 to 40'],
      ['10', '10万人', '5人'],
      ['15', '1', '2', '3'],
      ['1', '1.5 years', '2.5 years'],
      ['1', '1,000 people', '5'],
    ]) {
      expect([raw, picked(raw, ...labels)]).toEqual([raw, undefined])
      expect([raw, clicked(raw, ...labels)]).toEqual([raw, undefined])
      expect([raw, readBack(raw, labels[0])]).toEqual([raw, 'mismatch'])
    }
    for (const labels of [
      ['100 people', '10 people'],
      ['5+ people', '10+ people'],
      ['100人', '10人'],
    ]) {
      expect(picked('10', ...labels)).toBe(labels[1])
      expect(clicked('10', ...labels)).toBe(labels[1])
      expect(readBack('10', labels[1])).toBe('ok')
      expect(readBack('10', labels[0])).toBe('mismatch')
    }
    expect(readBack('10', 'Team size: 10 people')).toBe('ok')
    expect(readBack('10', 'Team size: 5-10 people')).toBe('mismatch')
  })

  it('takes a longer text only when it starts with the whole words', () => {
    expect(picked('Bachelor', "Bachelor's degree", 'Master')).toBe(
      "Bachelor's degree",
    )
    expect(clicked('New York', 'New York City', 'Newark')).toBe('New York City')
    expect(picked('Java', 'JavaScript', 'Go')).toBeUndefined()
    expect(picked('C', 'Objective C', 'Java')).toBeUndefined()
    expect(clicked('A', 'A positive', 'A negative')).toBeUndefined()
    const country = (raw: string, ...labels: string[]) =>
      matchOption(raw, choices(...labels), 'country')?.option.label
    expect(country('Niger', 'Nigeria', 'Kenya')).toBeUndefined()
    expect(country('Guinea', 'Equatorial Guinea', 'Kenya')).toBeUndefined()
    expect(country('Germany', 'Germany (DE)', 'Kenya')).toBe('Germany (DE)')
  })

  it('goes by the label when the values only count the options', () => {
    const list = ['1', '2', '3'].map((label, index) => ({
      value: String(index),
      label: `${label} people`,
    }))
    expect(matchOption('2', list, undefined)?.option.label).toBe('2 people')
    expect(matchOption('0', list, undefined)).toBeUndefined()
  })

  it('ticks the box with the same sign and reads a native select back', () => {
    const box = (label: string) =>
      field({ kind: 'checkbox', label, group: 'Skills', name: 'Skills' })
    const ticked = (label: string) =>
      buildFillPlan([box(label)], factsFromData({ skills: 'C++, Go' }))
        .entries[0].action
    expect(['C++', 'C', 'Go'].map(ticked)).toEqual([
      'check',
      'uncheck',
      'check',
    ])
    const blood = field({
      kind: 'select',
      label: 'Blood type',
      options: [
        { value: '1', label: 'AB-' },
        { value: '2', label: 'AB+' },
      ],
    })
    const plan = buildFillPlan([blood], factsFromData({ 'blood type': 'AB+' }))
    const status = (value: string) =>
      compareReadBack(plan.entries, [{ ...blood, value }])[0].status
    expect(status('2')).toBe('ok')
    expect(status('1')).toBe('mismatch')
  })
})

describe('number boxes', () => {
  const box = field({ inputType: 'number', label: 'Amount' })
  const written = (raw: string, overrides: Partial<FormField> = {}) =>
    adaptTextValue(raw, undefined, { ...box, ...overrides })

  it('get the number that was given', () => {
    for (const [raw, value] of [
      ['0.125', '0.125'],
      ['0,125', '0.125'],
      ['2,5', '2.5'],
      ['3.9', '3.9'],
      ['1.000,50', '1000.5'],
      ['1,000.50', '1000.5'],
      ['€1.234,50', '1234.5'],
      ['1 234,5', '1234.5'],
      ["1'234.50", '1234.5'],
      ['1.234.567', '1234567'],
      ['1,00,000', '100000'],
      ['$45,000', '45000'],
      ['USD 45,000', '45000'],
      ['5 years', '5'],
      ['-5', '-5'],
      ['-1.5 °C', '-1.5'],
      ['(500)', '-500'],
      ['02139', '02139'],
      ['12345678901234567890', '12345678901234567890'],
      ['1234 5678 9012', '123456789012'],
    ]) {
      expect([raw, written(raw).value, written(raw).error]).toEqual([
        raw,
        value,
        undefined,
      ])
    }
    expect(adaptTextValue('555-123-4567', 'tel', box).value).toBe('5551234567')
  })

  it('are left when the text holds no single clear number', () => {
    for (const raw of [
      '45.000',
      '3.875',
      '3,875',
      '3.875%',
      '$3.875',
      '3.875 GPA',
      '3.9/4.0',
      '10 to 15',
      '10-15',
      '5 ft 10',
      '03/04/1990',
      '03.04.1990',
      '1990-04-03',
      'SW1A 1AA',
      'INV2041',
      '45k',
      '1.5 million',
      '<5',
      'none',
    ]) {
      expect([raw, typeof written(raw).error]).toEqual([raw, 'string'])
    }
    expect(written('45.000').error).toContain('45 or 45000')
  })

  it('take an unclear number when the box or the source shows how to read it', () => {
    expect(written('3.875', { max: 4 }).value).toBe('3.875')
    expect(written('45.000', { min: 1000 }).value).toBe('45000')
    expect(written('45.000', { placeholder: 'e.g. 60000' }).value).toBe('45000')
    const filled = (data: Record<string, unknown>, value?: string) =>
      buildFillPlan([box], factsFromData(data), {
        ...(value && { overrides: [{ field: 'Amount', value }] }),
      }).entries[0].value
    expect(filled({ amount: '45.000' })).toBeUndefined()
    expect(filled({ amount: '45.000', grade: '2,5' })).toBe('45000')
    expect(filled({ amount: '3.875', fee: '$1,200.50' })).toBe('3.875')
    expect(filled({ amount: '45.000', a: '2,5', b: '2.5' })).toBeUndefined()
    expect(filled({ amount: 3.875 })).toBe('3.875')
    expect(filled({ amount: 'x' }, '3.875')).toBe('3.875')
  })

  it('read the limits of the box from the page', () => {
    const { document } = parseHTML(
      '<body><input type="number" name="gpa" min="0" max="4.0"><input name="a"></body>',
    )
    const read = new Function(
      'document',
      `return (${readFormInPage.toString()})({ maxFields: 9 })`,
    )(document).fields
    expect([read[0].min, read[0].max, 'min' in read[1]]).toEqual([0, 4, false])
  })
})

describe('a birthday asked for in three fields', () => {
  const two = (value: number) => String(value).padStart(2, '0')
  const count = (length: number, text: (n: number) => string) =>
    Array.from({ length }, (_, index) => text(index + 1))
  const parts = [
    field({
      id: 'f1',
      kind: 'select',
      label: 'Day of birth',
      options: choices(...count(31, two)),
    }),
    field({ id: 'f2', label: 'Month of birth' }),
    field({ id: 'f3', label: 'Year of birth' }),
  ]
  const values = (dob: string, dateOrder?: 'dmy' | 'mdy') =>
    buildFillPlan(parts, factsFromData({ dob }), { dateOrder }).entries.map(
      (entry) => entry.value,
    )

  it('finds the day in a list written with leading zeros', () => {
    expect(values('1990-04-03')).toEqual(['03', '4', '1990'])
  })

  it('reads an ambiguous date the way dateOrder says', () => {
    expect(values('03/04/1990', 'dmy')).toEqual(['03', '4', '1990'])
    expect(values('03/04/1990', 'mdy')).toEqual(['04', '3', '1990'])
    expect(values('03/04/1990')).toEqual([undefined, undefined, undefined])
  })

  const months = (locale: string) =>
    count(12, (n) =>
      new Intl.DateTimeFormat(locale, { month: 'long' }).format(
        new Date(2000, n - 1, 15),
      ),
    )
  /** Label of the option for day 3 or month 4, from values starting at `first`. */
  const chosen = (
    concept: 'bday-day' | 'bday-month',
    labels: string[],
    first: number,
  ) =>
    matchOption(
      concept === 'bday-day' ? '3' : '4',
      labels.map((label, index) => ({ value: String(index + first), label })),
      concept,
    )?.option.label

  it('goes by the day and month shown, not by the values behind them', () => {
    for (const first of [0, 1]) {
      expect(chosen('bday-month', months('en'), first)).toBe('April')
      expect(chosen('bday-month', months('de'), first)).toBe('April')
      expect(chosen('bday-month', months('fr'), first)).toBe('avril')
      expect(chosen('bday-month', count(12, two), first)).toBe('04')
      expect(chosen('bday-day', count(31, two), first)).toBe('03')
      expect(chosen('bday-day', count(31, String), first)).toBe('3')
    }
    // "0" can also stand for the heading of the list.
    expect(chosen('bday-month', ['Mois', ...months('fr')], 0)).toBe('avril')
  })

  it('finds days and months written with their unit', () => {
    expect(
      chosen(
        'bday-day',
        count(31, (n) => `${n}日`),
        1,
      ),
    ).toBe('3日')
    expect(
      chosen(
        'bday-day',
        count(31, (n) => `${n}일`),
        0,
      ),
    ).toBe('3일')
    expect(
      chosen(
        'bday-month',
        count(12, (n) => `${n}月`),
        0,
      ),
    ).toBe('4月')
    expect(
      chosen(
        'bday-month',
        count(12, (n) => `${n}월`),
        1,
      ),
    ).toBe('4월')
    expect(chosen('bday-month', ['04 - April', '05 - May'], 0)).toBe(
      '04 - April',
    )
    expect(chosen('bday-day', ['1', '2'], 1)).toBeUndefined()
  })
})

describe('labels in other scripts', () => {
  it('match a fact or an override with the same label', () => {
    const fields = ['氏名', 'Имя', 'Straße'].map((label, index) =>
      field({ id: `f${index + 1}`, label }),
    )
    const plan = buildFillPlan(
      fields,
      factsFromData({ 氏名: '山田 太郎', Straße: 'Hauptstr. 1' }),
      { overrides: [{ field: 'Имя', value: 'Ада' }] },
    )
    expect(plan.entries.map((entry) => entry.value)).toEqual([
      '山田 太郎',
      'Ада',
      'Hauptstr. 1',
    ])
  })

  it('still show the known words inside them', () => {
    expect(fieldConcept(field({ label: 'Emailアドレス' }))?.concept).toBe(
      'email',
    )
    expect(fieldConcept(field({ label: '☎️ Phone' }))?.confidence).toBe(0.92)
    expect(isSensitiveLabel('CVVコード')).toBe(true)
    expect(normalizeLabel('Größe')).toBe('große')
  })

  it('do not take a country whose name only starts the same', () => {
    const country = (raw: string, ...labels: string[]) =>
      matchOption(raw, choices(...labels), 'country')?.option.label
    expect(country('インドネシア', 'インド', '日本')).toBeUndefined()
    expect(country('인도네시아', '인도', '일본')).toBeUndefined()
    expect(country('日本', 'インド', '日本')).toBe('日本')
  })

  it('find a number written with its unit', () => {
    const list = Array.from({ length: 12 }, (_, index) => `${index + 1}人`)
    const people = field({
      kind: 'select',
      label: 'People',
      options: choices(...list),
    })
    const entry = (value: string) =>
      buildFillPlan([people], factsFromData({ people: value })).entries[0]
    expect(entry('1')).toMatchObject({ value: '1人', confidence: 0.9 })
    expect(entry('11').value).toBe('11人')
    expect(picked('10', '10万', '5万')).toBeUndefined()
  })
})
