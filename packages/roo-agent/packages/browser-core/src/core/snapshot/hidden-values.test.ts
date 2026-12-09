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
})
