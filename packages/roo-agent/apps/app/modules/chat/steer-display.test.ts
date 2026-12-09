import { describe, expect, it } from 'bun:test'
import {
  isUndeliveredSteerMessage,
  reviseLocalSteers,
  steerChipViews,
} from './steer-display'

const queued = (id: string, text = id, state = 'queued' as const) => ({
  id,
  text,
  createdAt: 1,
  updatedAt: 1,
  state,
})

describe('steerChipViews', () => {
  it('shows a sent message from the server queue while it waits, then as sent', () => {
    const local = [{ id: 'a', text: 'also b', posted: true }]
    expect(steerChipViews(local, [queued('a', 'also b')])).toEqual([
      { id: 'a', text: 'also b', state: 'queued', editable: true },
    ])
    expect(steerChipViews(local, [])).toEqual([
      { id: 'a', text: 'also b', state: 'sent', editable: false },
    ])
  })

  it('marks a message whose POST is in flight as sending', () => {
    expect(steerChipViews([{ id: 'a', text: 'x', posted: false }], [])).toEqual(
      [{ id: 'a', text: 'x', state: 'sending', editable: false }],
    )
  })

  it('locks a steer being delivered and keeps another panel’s steers', () => {
    expect(
      steerChipViews(
        [{ id: 'a', text: 'x', posted: true }],
        [queued('a', 'x', 'delivering' as never), queued('other')],
      ),
    ).toEqual([
      { id: 'a', text: 'x', state: 'delivering', editable: false },
      { id: 'other', text: 'other', state: 'queued', editable: true },
    ])
  })
})

describe('reviseLocalSteers', () => {
  it('edits and cancels by id', () => {
    const local = [
      { id: 'a', text: 'one', posted: true },
      { id: 'b', text: 'two', posted: true },
    ]
    expect(reviseLocalSteers(local, 'a', 'uno')[0]?.text).toBe('uno')
    expect(reviseLocalSteers(local, 'b', null).map((s) => s.id)).toEqual(['a'])
  })
})

describe('isUndeliveredSteerMessage', () => {
  it('reads the server marker on user messages only', () => {
    expect(
      isUndeliveredSteerMessage({
        role: 'user',
        metadata: { undeliveredSteer: true },
      }),
    ).toBe(true)
    expect(isUndeliveredSteerMessage({ role: 'user' })).toBe(false)
    expect(
      isUndeliveredSteerMessage({
        role: 'assistant',
        metadata: { undeliveredSteer: true },
      }),
    ).toBe(false)
  })
})
