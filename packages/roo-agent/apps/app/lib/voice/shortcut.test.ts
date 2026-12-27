import { describe, expect, it } from 'bun:test'
import {
  DEFAULT_VOICE_SHORTCUT,
  HotkeyTracker,
  type KeyLike,
  ShortcutCapture,
  sameShortcut,
  shortcutFromCodes,
  shortcutLabel,
  shortcutWarning,
  VOICE_SHORTCUT_PRESETS,
  type VoiceShortcut,
  voiceShortcutPresets,
} from './shortcut'

const FLAG_OF: Record<string, keyof KeyLike> = {
  Control: 'ctrlKey',
  Alt: 'altKey',
  Shift: 'shiftKey',
  Meta: 'metaKey',
}

/** Simulates a keyboard whose modifier flags follow the held keys. */
function keyboard(tracker: HotkeyTracker | ShortcutCapture) {
  const held = new Set<string>()
  const event = (code: string, repeat = false): KeyLike => {
    const flags = {
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
    }
    for (const key of held) {
      const family = Object.keys(FLAG_OF).find((f) => key.startsWith(f))
      if (family)
        (flags as Record<string, boolean>)[FLAG_OF[family] as string] = true
    }
    return { code, repeat, ...flags }
  }
  return {
    down(code: string, repeat = false) {
      held.add(code)
      return tracker.keyDown(event(code, repeat))
    },
    up(code: string) {
      held.delete(code)
      return tracker.keyUp(event(code))
    },
    /** The key is let go but the browser never reports it (⌘ held). */
    lose(code: string) {
      held.delete(code)
    },
  }
}

/** Records a combo the way the settings recorder does, then uses it. */
function recordThenUse(
  press: string[],
  release: string[] = [...press].reverse(),
  lost: string[] = [],
) {
  const capture = new ShortcutCapture()
  const recorder = keyboard(capture)
  for (const code of press) recorder.down(code)
  let recorded: VoiceShortcut | null = null
  for (const code of release) {
    if (lost.includes(code)) {
      recorder.lose(code)
      continue
    }
    recorded = (recorder.up(code) as VoiceShortcut | null) ?? recorded
  }
  if (!recorded) return { recorded: null, edges: [] as string[] }

  const tracker = new HotkeyTracker(recorded)
  const keys = keyboard(tracker)
  const edges: (string | null)[] = []
  for (const code of press) edges.push(keys.down(code) as string | null)
  for (const code of release) {
    if (lost.includes(code)) keys.lose(code)
    else edges.push(keys.up(code) as string | null)
  }
  return { recorded, edges: edges.filter(Boolean) as string[] }
}

describe('HotkeyTracker', () => {
  it('presses and releases a lone Right Option', () => {
    const keys = keyboard(new HotkeyTracker(['AltRight']))
    expect(keys.down('AltRight')).toBe('press')
    expect(keys.up('AltRight')).toBe('release')
  })

  it('ignores the left key for a side-specific combo', () => {
    const keys = keyboard(new HotkeyTracker(['AltRight']))
    expect(keys.down('AltLeft')).toBeNull()
    expect(keys.up('AltLeft')).toBeNull()
  })

  it('ignores key-repeat while held', () => {
    const keys = keyboard(new HotkeyTracker(['Control', 'Shift', 'Space']))
    expect(keys.down('ControlLeft')).toBeNull()
    expect(keys.down('ShiftRight')).toBeNull()
    expect(keys.down('Space')).toBe('press')
    expect(keys.down('Space', true)).toBeNull()
    expect(keys.down('Space', true)).toBeNull()
    expect(keys.up('Space')).toBe('release')
  })

  it('matches side-agnostic modifiers on either side, in any order', () => {
    const keys = keyboard(new HotkeyTracker(['Control', 'Alt']))
    expect(keys.down('AltRight')).toBeNull()
    expect(keys.down('ControlLeft')).toBe('press')
    expect(keys.up('AltRight')).toBe('release')
  })

  it('interrupts when another key joins (Option+e typing an accent)', () => {
    const keys = keyboard(new HotkeyTracker(['AltRight']))
    expect(keys.down('AltRight')).toBe('press')
    expect(keys.down('KeyE')).toBe('interrupt')
    expect(keys.up('KeyE')).toBeNull()
    // Re-satisfied by a keyup is not a fresh press.
    expect(keys.up('AltRight')).toBeNull()
    expect(keys.down('AltRight')).toBe('press')
  })

  it('does not fire when extra keys are already held', () => {
    const keys = keyboard(new HotkeyTracker(['AltRight']))
    keys.down('ShiftLeft')
    expect(keys.down('AltRight')).toBeNull()
  })

  it('releases on reset (window blur) only when active', () => {
    const tracker = new HotkeyTracker(['AltRight'])
    expect(tracker.reset()).toBeNull()
    keyboard(tracker).down('AltRight')
    expect(tracker.reset()).toBe('release')
    expect(tracker.isActive).toBe(false)
  })

  it('ignores Caps Lock on macOS, where it stays down until switched off', () => {
    const tracker = new HotkeyTracker(['AltRight'], true)
    const plain = {
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
    }
    // macOS reports Caps Lock going on as keydown and off as keyup.
    expect(tracker.keyDown({ code: 'CapsLock', ...plain })).toBeNull()
    expect(tracker.keyDown({ code: 'AltRight', ...plain, altKey: true })).toBe(
      'press',
    )
    expect(tracker.keyUp({ code: 'AltRight', ...plain })).toBe('release')
  })

  it('treats Caps Lock held on Windows as another key, as before', () => {
    const tracker = new HotkeyTracker(['AltRight'], false)
    const plain = {
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
    }
    expect(tracker.keyDown({ code: 'CapsLock', ...plain })).toBeNull()
    expect(
      tracker.keyDown({ code: 'AltRight', ...plain, altKey: true }),
    ).toBeNull()
    expect(tracker.keyUp({ code: 'CapsLock', ...plain })).toBeNull()
    expect(tracker.keyDown({ code: 'AltRight', ...plain, altKey: true })).toBe(
      'press',
    )
    expect(tracker.keyDown({ code: 'CapsLock', ...plain })).toBe('interrupt')
  })

  it('tracks a saved shortcut that uses Caps Lock on every platform', () => {
    const plain = {
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
    }
    for (const isMac of [true, false]) {
      const tracker = new HotkeyTracker(['CapsLock'], isMac)
      expect(tracker.keyDown({ code: 'CapsLock', ...plain })).toBe('press')
      expect(tracker.keyUp({ code: 'CapsLock', ...plain })).toBe('release')
    }
  })

  it('recovers from a lost keyup using the modifier flags', () => {
    const tracker = new HotkeyTracker(['Control', 'Alt'])
    const plain = {
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
    }
    tracker.keyDown({ code: 'ControlLeft', ...plain, ctrlKey: true })
    // Control's keyup was lost while another window had focus; the next event
    // reports Control up, so Alt alone must not complete a stale combo.
    expect(
      tracker.keyDown({ code: 'AltLeft', ...plain, altKey: true }),
    ).toBeNull()
  })

  it('treats releasing Command as releasing keys macOS never reported', () => {
    const keys = keyboard(new HotkeyTracker(['Meta', 'KeyJ']))
    keys.down('MetaLeft')
    expect(keys.down('KeyJ')).toBe('press')
    // No keyup for KeyJ arrives while Command is held.
    expect(keys.up('MetaLeft')).toBe('release')
    expect(keys.down('MetaLeft')).toBeNull()
  })

  it('knows its typing key is still held after the modifier was let go', () => {
    const tracker = new HotkeyTracker(['Control', 'Space'])
    const keys = keyboard(tracker)
    keys.down('ControlLeft')
    keys.down('Space')
    keys.up('ControlLeft')
    expect(tracker.isTypingKeyDown('Space')).toBe(true)
    keys.up('Space')
    expect(tracker.isTypingKeyDown('Space')).toBe(false)
  })

  it('does not swallow ordinary typing of the shortcut key without its modifier', () => {
    const tracker = new HotkeyTracker(['Control', 'Space'])
    const keys = keyboard(tracker)
    expect(keys.down('Space')).toBeNull()
    expect(tracker.isTypingKeyDown('Space')).toBe(false)
    expect(keys.down('Space', true)).toBeNull()
    expect(tracker.isTypingKeyDown('Space')).toBe(false)
    keys.up('Space')
  })

  it('reports which keys belong to the combo', () => {
    const tracker = new HotkeyTracker(['Control', 'Space'])
    expect(tracker.isComboKey('ControlRight')).toBe(true)
    expect(tracker.isComboKey('Space')).toBe(true)
    expect(tracker.isComboKey('KeyA')).toBe(false)
  })
})

describe('any combination can be recorded and used', () => {
  it('Control + Command, modifiers only', () => {
    const { recorded, edges } = recordThenUse(['ControlLeft', 'MetaLeft'])
    expect(recorded).toEqual(['Control', 'Meta'])
    expect(edges).toEqual(['press', 'release'])
    expect(shortcutLabel(['Control', 'Meta'], true)).toBe(
      '⌃ Control + ⌘ Command',
    )
    // Either side, either order.
    const keys = keyboard(new HotkeyTracker(['Control', 'Meta']))
    expect(keys.down('MetaRight')).toBeNull()
    expect(keys.down('ControlRight')).toBe('press')
    expect(keys.up('ControlRight')).toBe('release')
  })

  it('Control + Command is cancelled by a ⌃⌘ shortcut', () => {
    const keys = keyboard(new HotkeyTracker(['Control', 'Meta']))
    keys.down('ControlLeft')
    expect(keys.down('MetaLeft')).toBe('press')
    expect(keys.down('KeyF')).toBe('interrupt')
  })

  it('Control + Option', () => {
    const { recorded, edges } = recordThenUse(['AltLeft', 'ControlRight'])
    expect(recorded).toEqual(['Control', 'Alt'])
    expect(edges).toEqual(['press', 'release'])
  })

  it('Command + Shift + Space, though macOS drops the Space keyup', () => {
    const { recorded, edges } = recordThenUse(
      ['MetaLeft', 'ShiftLeft', 'Space'],
      ['Space', 'ShiftLeft', 'MetaLeft'],
      ['Space'],
    )
    expect(recorded).toEqual(['Shift', 'Meta', 'Space'])
    // Released when Shift lets go (the lost Space keyup does not matter).
    expect(edges).toEqual(['press', 'release'])
  })

  it('Command + Shift + Space released Command first', () => {
    const { recorded, edges } = recordThenUse(
      ['MetaLeft', 'ShiftLeft', 'Space'],
      ['MetaLeft', 'ShiftLeft', 'Space'],
      ['Space'],
    )
    expect(recorded).toEqual(['Shift', 'Meta', 'Space'])
    expect(edges).toEqual(['press', 'release'])
  })

  it('a single function key such as F5', () => {
    const { recorded, edges } = recordThenUse(['F5'])
    expect(recorded).toEqual(['F5'])
    expect(edges).toEqual(['press', 'release'])
    expect(shortcutWarning(['F5'])).toBeNull()
    expect(shortcutWarning(['F5'], true)).toContain('Fn')
  })

  it('Right Option alone', () => {
    const { recorded, edges } = recordThenUse(['AltRight'])
    expect(recorded).toEqual(['AltRight'])
    expect(edges).toEqual(['press', 'release'])
  })

  it('offers Windows presets in Windows terms, with no Windows-key preset', () => {
    const presets = voiceShortcutPresets(false)
    expect(presets.map((preset) => preset.keys)).toEqual([
      ['AltRight'],
      ['ControlRight'],
      ['Control', 'Alt'],
    ])
    for (const preset of presets) {
      expect(preset.note).not.toMatch(/Option|Command|⌘|⌃|VoiceOver/)
      expect(shortcutWarning(preset.keys, false)).toBeNull()
    }
    expect(voiceShortcutPresets(true)).toBe(VOICE_SHORTCUT_PRESETS)
  })

  it('offers Control + Command as a preset', () => {
    expect(
      VOICE_SHORTCUT_PRESETS.some((preset) =>
        sameShortcut(preset.keys, ['Meta', 'Control']),
      ),
    ).toBe(true)
  })
})

describe('ShortcutCapture', () => {
  it('captures the largest set held, once all keys are up', () => {
    const capture = new ShortcutCapture()
    const keys = keyboard(capture)
    keys.down('ControlLeft')
    keys.down('AltRight')
    expect(capture.current).toEqual(['ControlLeft', 'AltRight'])
    expect(keys.up('ControlLeft')).toBeNull()
    expect(keys.up('AltRight')).toEqual(['Control', 'Alt'])
  })

  it('keeps the side of a lone modifier', () => {
    const keys = keyboard(new ShortcutCapture())
    keys.down('AltRight')
    expect(keys.up('AltRight')).toEqual(['AltRight'])
  })

  it('records a combo on macOS while Caps Lock is on', () => {
    const capture = new ShortcutCapture(true)
    const plain = {
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
    }
    expect(capture.keyDown({ code: 'CapsLock', ...plain })).toBeNull()
    expect(capture.current).toEqual([])
    capture.keyDown({ code: 'AltRight', ...plain, altKey: true })
    expect(capture.keyUp({ code: 'AltRight', ...plain })).toEqual(['AltRight'])
  })

  it('records Caps Lock alone and with other keys on Windows', () => {
    const plain = {
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
    }
    const alone = new ShortcutCapture(false)
    expect(alone.keyDown({ code: 'CapsLock', ...plain })).toBeNull()
    expect(alone.current).toEqual(['CapsLock'])
    expect(alone.keyUp({ code: 'CapsLock', ...plain })).toEqual(['CapsLock'])

    const combo = new ShortcutCapture(false)
    expect(combo.keyDown({ code: 'CapsLock', ...plain })).toBeNull()
    combo.keyDown({ code: 'AltRight', ...plain, altKey: true })
    expect(combo.keyUp({ code: 'CapsLock', ...plain, altKey: true })).toBeNull()
    expect(combo.keyUp({ code: 'AltRight', ...plain })).toEqual([
      'Alt',
      'CapsLock',
    ])
  })

  it('cancels on a bare Escape', () => {
    const keys = keyboard(new ShortcutCapture())
    expect(keys.down('Escape')).toEqual({ cancelled: true })
  })
})

describe('shortcut helpers', () => {
  it('defaults to Right Option', () => {
    expect(DEFAULT_VOICE_SHORTCUT).toEqual(['AltRight'])
    expect(shortcutLabel(DEFAULT_VOICE_SHORTCUT, true)).toBe('Right ⌥ Option')
    expect(shortcutLabel(['Control', 'Shift', 'KeyK'], false)).toBe(
      'Ctrl + Shift + K',
    )
  })

  it('normalizes combos for comparison', () => {
    expect(shortcutFromCodes(['KeyK', 'ShiftLeft', 'ControlRight'])).toEqual([
      'Control',
      'Shift',
      'KeyK',
    ])
    expect(sameShortcut(['Alt', 'Control'], ['Control', 'Alt'])).toBe(true)
    expect(sameShortcut(['AltRight'], ['Alt'])).toBe(false)
    expect(shortcutFromCodes([])).toBeNull()
  })

  it('warns about combos that fight typing', () => {
    expect(shortcutWarning(['AltRight'])).toBeNull()
    expect(shortcutWarning(['ShiftLeft'])).toContain('capital')
    expect(shortcutWarning(['KeyA'])).toContain('typing key')
    expect(shortcutWarning(['Meta', 'KeyJ'], true)).toContain('⌘')
    expect(shortcutWarning(['MetaRight'])).toContain('Start menu')
  })
})
