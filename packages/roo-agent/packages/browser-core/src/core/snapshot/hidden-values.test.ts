import { describe, expect, it } from 'bun:test'
import {
  HIDDEN_VALUE_TEXT,
  hideValueInSnapshots,
  isHiddenValue,
} from './hidden-values'
import { RefMap } from './refs'
import { renderSnapshot } from './render'

describe('hidden snapshot values', () => {
  it('hides a value until it expires', () => {
    hideValueInSnapshots('481516', 1_000, 0)
    expect(isHiddenValue('481516', 500)).toBe(true)
    expect(isHiddenValue('481516', 1_500)).toBe(false)
    expect(isHiddenValue('000000', 0)).toBe(false)
  })

  it('masks the value in rendered snapshots', () => {
    hideValueInSnapshots('902114')
    const { text } = renderSnapshot(
      [
        {
          nodeId: '1',
          role: { type: 'role', value: 'RootWebArea' },
          childIds: ['2', '3'],
        },
        {
          nodeId: '2',
          role: { type: 'role', value: 'textbox' },
          name: { type: 'computedString', value: 'Code' },
          value: { type: 'string', value: '902114' },
          backendDOMNodeId: 7,
        },
        {
          nodeId: '3',
          role: { type: 'role', value: 'textbox' },
          name: { type: 'computedString', value: 'Name' },
          value: { type: 'string', value: 'Ada' },
          backendDOMNodeId: 8,
        },
      ],
      { refs: new RefMap() },
    )
    expect(text).toContain(HIDDEN_VALUE_TEXT)
    expect(text).not.toContain('902114')
    expect(text).toContain('"Ada"')
  })

  it('masks a code the page formatted with spaces', () => {
    hideValueInSnapshots('123456')
    const { text } = renderSnapshot(
      [
        {
          nodeId: '1',
          role: { type: 'role', value: 'RootWebArea' },
          childIds: ['2'],
        },
        {
          nodeId: '2',
          role: { type: 'role', value: 'textbox' },
          name: { type: 'computedString', value: 'Code' },
          value: { type: 'string', value: '123 456' },
          backendDOMNodeId: 7,
        },
      ],
      { refs: new RefMap() },
    )
    expect(text).toContain(HIDDEN_VALUE_TEXT)
    expect(text).not.toContain('123 456')
  })

  it('masks a code split across single-digit fields', () => {
    hideValueInSnapshots('482913')
    const digits = ['4', '8', '2', '9', '1', '3']
    const children = digits.map((_, index) => `d${index}`)
    const nodes = [
      {
        nodeId: '1',
        role: { type: 'role', value: 'RootWebArea' },
        childIds: children,
      },
      ...digits.map((digit, index) => ({
        nodeId: `d${index}`,
        role: { type: 'role', value: 'textbox' },
        name: { type: 'computedString', value: `Digit ${index + 1}` },
        value: { type: 'string', value: digit },
        backendDOMNodeId: 10 + index,
      })),
    ]
    const { text } = renderSnapshot(nodes, { refs: new RefMap() })
    expect(text).not.toContain(': "4"')
    expect(text).not.toContain(': "8"')
    expect(text).not.toContain(': "2"')
    expect(text).not.toContain(': "9"')
    expect(text).not.toContain(': "1"')
    expect(text).not.toContain(': "3"')
    expect(text.match(/\[hidden one-time code\]/g)?.length).toBe(6)
    expect(isHiddenValue('7')).toBe(false)
  })

  it('keeps unrelated short numbers outside code fields visible', () => {
    hideValueInSnapshots('482913')
    const { text } = renderSnapshot(
      [
        {
          nodeId: '1',
          role: { type: 'role', value: 'RootWebArea' },
          childIds: ['2'],
        },
        {
          nodeId: '2',
          role: { type: 'role', value: 'spinbutton' },
          name: { type: 'computedString', value: 'Quantity' },
          value: { type: 'string', value: '3' },
          backendDOMNodeId: 7,
        },
      ],
      { refs: new RefMap() },
    )
    expect(text).toBe('- spinbutton "Quantity" [ref=e1]: "3"')
  })
})
