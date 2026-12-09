import { describe, expect, it } from 'bun:test'
import {
  CLICK_MAX_MS,
  HOTKEY_MIN_HOLD_MS,
  IDLE,
  type PushToTalkEvent,
  type PushToTalkState,
  pushToTalkTransition,
} from './pushToTalk'

function run(events: PushToTalkEvent[], from: PushToTalkState = IDLE) {
  let state = from
  const effects: unknown[] = []
  for (const event of events) {
    const next = pushToTalkTransition(state, event)
    state = next.state
    if (next.effect) effects.push(next.effect)
  }
  return { state, effects }
}

describe('pushToTalkTransition', () => {
  it('a short click starts hands-free dictation; a second click stops it', () => {
    const first = run([
      { type: 'pointerDown', at: 0 },
      { type: 'pointerUp', at: CLICK_MAX_MS - 1 },
    ])
    expect(first.state.mode).toBe('toggle')
    expect(first.effects).toEqual([{ kind: 'start' }])

    const second = run(
      [
        { type: 'pointerDown', at: 5000 },
        { type: 'pointerUp', at: 5050 },
      ],
      first.state,
    )
    expect(second.state).toEqual(IDLE)
    expect(second.effects).toEqual([{ kind: 'stop', hold: false }])
  })

  it('holding the button records until release', () => {
    const { state, effects } = run([
      { type: 'pointerDown', at: 0 },
      { type: 'pointerUp', at: CLICK_MAX_MS + 500 },
    ])
    expect(state).toEqual(IDLE)
    expect(effects).toEqual([{ kind: 'start' }, { kind: 'stop', hold: true }])
  })

  it('the hotkey records while held and stops on release', () => {
    const { effects } = run([
      { type: 'hotkeyDown', at: 0 },
      { type: 'hotkeyUp', at: 2000 },
    ])
    expect(effects).toEqual([{ kind: 'start' }, { kind: 'stop', hold: true }])
  })

  it('drops a hotkey tap too short to be a hold', () => {
    const { effects } = run([
      { type: 'hotkeyDown', at: 0 },
      { type: 'hotkeyUp', at: HOTKEY_MIN_HOLD_MS - 1 },
    ])
    expect(effects).toEqual([{ kind: 'start' }, { kind: 'cancel' }])
  })

  it('cancels when the hotkey turns out to be part of another shortcut', () => {
    const { state, effects } = run([
      { type: 'hotkeyDown', at: 0 },
      { type: 'hotkeyInterrupt' },
      { type: 'hotkeyUp', at: 3000 },
    ])
    expect(state).toEqual(IDLE)
    expect(effects).toEqual([{ kind: 'start' }, { kind: 'cancel' }])
  })

  it('stops (keeping the words) when focus leaves mid-hold', () => {
    expect(
      run([{ type: 'hotkeyDown', at: 0 }, { type: 'blur' }]).effects,
    ).toEqual([{ kind: 'start' }, { kind: 'stop', hold: false }])
    expect(
      run([{ type: 'pointerDown', at: 0 }, { type: 'blur' }]).effects,
    ).toEqual([{ kind: 'start' }, { kind: 'stop', hold: false }])
  })

  it('keeps hands-free dictation across focus changes', () => {
    const { state, effects } = run([{ type: 'blur' }], { mode: 'toggle' })
    expect(state.mode).toBe('toggle')
    expect(effects).toEqual([])
  })

  it('the hotkey ends click-started dictation', () => {
    const { state, effects } = run([{ type: 'hotkeyDown', at: 0 }], {
      mode: 'toggle',
    })
    expect(state).toEqual(IDLE)
    expect(effects).toEqual([{ kind: 'stop', hold: false }])
  })

  it('ignores a second input while one gesture is in progress', () => {
    expect(
      run([{ type: 'pointerDown', at: 10 }], { mode: 'hotkey', since: 0 })
        .effects,
    ).toEqual([])
    expect(
      run([{ type: 'hotkeyDown', at: 10 }], { mode: 'pointer', since: 0 })
        .effects,
    ).toEqual([])
    expect(run([{ type: 'pointerUp', at: 10 }]).effects).toEqual([])
    expect(run([{ type: 'hotkeyUp', at: 10 }]).effects).toEqual([])
  })

  it('returns to idle when the engine ends on its own', () => {
    expect(
      run([{ type: 'ended' }], { mode: 'hotkey', since: 0 }).state,
    ).toEqual(IDLE)
  })
})
