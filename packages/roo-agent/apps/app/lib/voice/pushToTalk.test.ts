import { describe, expect, it } from 'bun:test'
import {
  CLICK_MAX_MS,
  HOTKEY_MIN_HOLD_MS,
  IDLE,
  type PushToTalkEvent,
  type PushToTalkState,
  pushToTalkTransition,
  watchDocumentHidden,
  watchWindowBlur,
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

  it('stops and keeps the words when the panel is hidden', () => {
    for (const from of [
      { mode: 'toggle' },
      { mode: 'pointer', since: 0 },
      { mode: 'hotkey', since: 0 },
    ] satisfies PushToTalkState[]) {
      const { state, effects } = run([{ type: 'hidden' }], from)
      expect(state).toEqual(IDLE)
      expect(effects).toEqual([{ kind: 'stop', hold: false }])
    }
    expect(run([{ type: 'hidden' }]).effects).toEqual([])
  })

  it('the hotkey ends click-started dictation', () => {
    const { state, effects } = run([{ type: 'hotkeyDown', at: 0 }], {
      mode: 'toggle',
    })
    expect(state).toEqual(IDLE)
    expect(effects).toEqual([{ kind: 'stop', hold: false }])
  })

  it('ignores the hotkey and stray releases while the button is held', () => {
    expect(
      run([{ type: 'hotkeyDown', at: 10 }], { mode: 'pointer', since: 0 })
        .effects,
    ).toEqual([])
    expect(run([{ type: 'pointerUp', at: 10 }]).effects).toEqual([])
    expect(run([{ type: 'hotkeyUp', at: 10 }]).effects).toEqual([])
  })

  it('the button stops a hotkey recording whose release was never seen', () => {
    // A panel opened by the key mounts after a quick release, or the page's
    // `up` is lost: the hold looks live forever. The button must end it, or
    // it stays dead until the page is reloaded.
    const stuck = run([{ type: 'hotkeyDown', at: 0 }])
    expect(stuck.state.mode).toBe('hotkey')

    const click = run(
      [
        { type: 'pointerDown', at: 60_000 },
        { type: 'pointerUp', at: 60_050 },
      ],
      stuck.state,
    )
    expect(click.state).toEqual(IDLE)
    expect(click.effects).toEqual([{ kind: 'stop', hold: false }])

    // The button works normally again afterwards.
    expect(
      run([{ type: 'pointerDown', at: 70_000 }], click.state).effects,
    ).toEqual([{ kind: 'start' }])
  })

  it('a press after a lost button release stops instead of doing nothing', () => {
    const { state, effects } = run([{ type: 'pointerDown', at: 10_000 }], {
      mode: 'pointer',
      since: 0,
    })
    expect(state).toEqual(IDLE)
    expect(effects).toEqual([{ kind: 'stop', hold: false }])
  })

  it('returns to idle when the engine ends on its own', () => {
    expect(
      run([{ type: 'ended' }], { mode: 'hotkey', since: 0 }).state,
    ).toEqual(IDLE)
  })
})

describe('microphone lost while recording', () => {
  it('stops and keeps what was said, hands-free or held', () => {
    for (const from of [
      { mode: 'toggle' },
      { mode: 'pointer', since: 0 },
      { mode: 'hotkey', since: 0 },
    ] satisfies PushToTalkState[]) {
      const { state, effects } = run([{ type: 'micLost' }], from)
      expect(state).toEqual(IDLE)
      expect(effects).toEqual([{ kind: 'stop', hold: false }])
    }
  })

  it('does nothing when nothing is recording', () => {
    expect(run([{ type: 'micLost' }]).effects).toEqual([])
  })
})

describe('document hidden', () => {
  it('stops recording when the panel becomes hidden, not when shown again', () => {
    const document = new EventTarget() as EventTarget & {
      visibilityState: DocumentVisibilityState
    }
    document.visibilityState = 'visible'
    const seen: PushToTalkEvent[] = []
    const stop = watchDocumentHidden(document as unknown as Document, (event) =>
      seen.push(event),
    )

    document.visibilityState = 'hidden'
    document.dispatchEvent(new Event('visibilitychange'))
    document.visibilityState = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
    expect(seen).toEqual([{ type: 'hidden' }])

    stop()
    document.visibilityState = 'hidden'
    document.dispatchEvent(new Event('visibilitychange'))
    expect(seen).toEqual([{ type: 'hidden' }])
  })
})

describe('window blur', () => {
  it('ends a mouse hold when the window loses focus', () => {
    const target = new EventTarget()
    let state = { mode: 'pointer', since: 0 } as PushToTalkState
    const effects: unknown[] = []
    const stop = watchWindowBlur(target, (event) => {
      const next = pushToTalkTransition(state, event)
      state = next.state
      effects.push(next.effect)
    })

    target.dispatchEvent(new Event('blur'))

    expect(state).toEqual(IDLE)
    expect(effects).toEqual([{ kind: 'stop', hold: false }])
    stop()
  })

  it('stops listening once disposed', () => {
    const target = new EventTarget()
    const seen: PushToTalkEvent[] = []
    const stop = watchWindowBlur(target, (event) => seen.push(event))

    stop()
    target.dispatchEvent(new Event('blur'))

    expect(seen).toEqual([])
  })
})
