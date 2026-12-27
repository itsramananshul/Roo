/**
 * Push-to-talk keyboard shortcuts: the stored shape, how a combo is shown, how
 * one is recorded from real key presses, and the tracker that turns a stream of
 * keydown/keyup events into press / release / interrupt edges.
 *
 * The same tracker runs in two places: the side panel (when it has focus) and
 * the voice-hotkey content script (when a web page has focus). It is pure so
 * both behave identically and so it can be tested without a browser.
 *
 * Why there is no Fn: macOS consumes the Fn/Globe key in the keyboard driver,
 * so Chromium never dispatches a keydown for it and no page or extension can
 * see it. Every combo here is made of keys the browser does report.
 */

import { isMacPlatform } from '@/lib/platform'

/**
 * A combo is a list of tokens that must all be held, and nothing else.
 *
 * A token is either a side-agnostic modifier (`Control`, `Alt`, `Shift`,
 * `Meta`), matching the left or right key, or a physical `KeyboardEvent.code`
 * such as `AltRight` or `Space`, matching only that key.
 */
export type VoiceShortcut = string[]

const MODIFIER_TOKENS = ['Control', 'Alt', 'Shift', 'Meta'] as const
type ModifierToken = (typeof MODIFIER_TOKENS)[number]

const MODIFIER_CODES: Record<ModifierToken, readonly string[]> = {
  Control: ['ControlLeft', 'ControlRight'],
  Alt: ['AltLeft', 'AltRight'],
  Shift: ['ShiftLeft', 'ShiftRight'],
  Meta: ['MetaLeft', 'MetaRight'],
}

/** Right Option (Right Alt off a Mac) alone: easy to hold, and the OS and Chrome bind nothing to it. */
export const DEFAULT_VOICE_SHORTCUT: VoiceShortcut = ['AltRight']

export interface ShortcutPreset {
  keys: VoiceShortcut
  note: string
}

export const VOICE_SHORTCUT_PRESETS: ShortcutPreset[] = [
  {
    keys: ['AltRight'],
    note: 'Recommended. Typing Option+letter characters still works: the extra key cancels the recording.',
  },
  {
    keys: ['MetaRight'],
    note: 'Right Command alone. A ⌘ shortcut typed with it cancels the recording.',
  },
  {
    keys: ['Control', 'Meta'],
    note: 'Either side, no letter: hold ⌃ Control and ⌘ Command together. A ⌃⌘ shortcut typed with them (⌃⌘F, ⌃⌘Q) cancels the recording.',
  },
  {
    keys: ['Control', 'Alt'],
    note: 'Either side. Avoid it if you use VoiceOver, which uses Control+Option.',
  },
]

/**
 * The same choices in Windows and Linux terms. No Windows-key preset: Windows
 * opens the Start menu when the Windows key is let go on its own.
 */
export const OTHER_VOICE_SHORTCUT_PRESETS: ShortcutPreset[] = [
  {
    keys: ['AltRight'],
    note: 'Recommended. Right Alt alone. An Alt shortcut typed with it cancels the recording. If your keyboard has AltGr there instead, pick another.',
  },
  {
    keys: ['ControlRight'],
    note: 'Right Ctrl alone. A Ctrl shortcut typed with it cancels the recording.',
  },
  {
    keys: ['Control', 'Alt'],
    note: 'Either side, no letter: hold Ctrl and Alt together. A Ctrl+Alt shortcut typed with them cancels the recording.',
  },
]

/** The presets in the user's own keyboard's terms. */
export function voiceShortcutPresets(isMac: boolean): ShortcutPreset[] {
  return isMac ? VOICE_SHORTCUT_PRESETS : OTHER_VOICE_SHORTCUT_PRESETS
}

function isModifierToken(token: string): token is ModifierToken {
  return (MODIFIER_TOKENS as readonly string[]).includes(token)
}

/** The modifier family a physical code belongs to, if any. */
export function modifierOf(code: string): ModifierToken | undefined {
  for (const token of MODIFIER_TOKENS) {
    if (MODIFIER_CODES[token].includes(code)) return token
  }
  return undefined
}

function tokenMatches(token: string, code: string): boolean {
  return isModifierToken(token)
    ? MODIFIER_CODES[token].includes(code)
    : token === code
}

/**
 * Keys that type nothing, so one alone is a fine push-to-talk key: function
 * keys and the rarely used navigation/system keys.
 */
export function isNonTypingKey(code: string): boolean {
  return (
    /^F([1-9]|1[0-9]|2[0-4])$/.test(code) ||
    ['Pause', 'ScrollLock', 'Insert', 'ContextMenu', 'Help'].includes(code)
  )
}

/** Whether the combo has a key other than modifiers (that key types text). */
export function hasNonModifierKey(shortcut: VoiceShortcut): boolean {
  return shortcut.some((token) => !isModifierToken(token) && !modifierOf(token))
}

const MAC_MODIFIER_LABELS: Record<ModifierToken, string> = {
  Control: '⌃ Control',
  Alt: '⌥ Option',
  Shift: '⇧ Shift',
  Meta: '⌘ Command',
}

const OTHER_MODIFIER_LABELS: Record<ModifierToken, string> = {
  Control: 'Ctrl',
  Alt: 'Alt',
  Shift: 'Shift',
  Meta: 'Win',
}

/** One token as the user knows it, e.g. `Right ⌥ Option`, `K`, `Space`. */
export function tokenLabel(token: string, isMac: boolean): string {
  const labels = isMac ? MAC_MODIFIER_LABELS : OTHER_MODIFIER_LABELS
  if (isModifierToken(token)) return labels[token]
  const family = modifierOf(token)
  if (family) {
    const side = token.endsWith('Right') ? 'Right' : 'Left'
    return `${side} ${labels[family]}`
  }
  if (token.startsWith('Key')) return token.slice(3)
  if (token.startsWith('Digit')) return token.slice(5)
  return token
}

export function shortcutLabel(shortcut: VoiceShortcut, isMac: boolean): string {
  return shortcut.map((token) => tokenLabel(token, isMac)).join(' + ')
}

/** Order modifiers first, then the rest, so equal combos compare equal. */
function normalize(tokens: string[]): VoiceShortcut {
  const rank = (token: string) => {
    const family = isModifierToken(token) ? token : modifierOf(token)
    return family ? MODIFIER_TOKENS.indexOf(family) : MODIFIER_TOKENS.length
  }
  return [...new Set(tokens)].sort((a, b) => rank(a) - rank(b))
}

export function sameShortcut(a: VoiceShortcut, b: VoiceShortcut): boolean {
  const left = normalize(a)
  const right = normalize(b)
  return (
    left.length === right.length && left.every((t, index) => t === right[index])
  )
}

/**
 * Turns the physical keys held at the peak of a recording into a combo.
 *
 * A lone modifier keeps its side (Right Option alone is a useful key; plain
 * "Option" alone would fire on every Option+letter). In a combo, modifiers
 * become side-agnostic so Control+Option works with either hand.
 */
export function shortcutFromCodes(codes: string[]): VoiceShortcut | null {
  const unique = [...new Set(codes)].filter(Boolean)
  if (unique.length === 0) return null
  if (unique.length === 1) return unique
  return normalize(unique.map((code) => modifierOf(code) ?? code))
}

/**
 * Why a combo would be a poor push-to-talk key, or null when it is fine.
 * Advisory only: the user may keep it.
 */
export function shortcutWarning(
  shortcut: VoiceShortcut,
  isMac = false,
): string | null {
  if (shortcut.length === 1) {
    const [token] = shortcut
    if (token === 'ShiftLeft' || token === 'ShiftRight') {
      return 'Shift alone fires whenever you type a capital letter; recordings will start and cancel constantly.'
    }
    if (token === 'ControlLeft' || token === 'MetaLeft') {
      return 'This key starts most shortcuts. It works, but every shortcut briefly starts and cancels a recording.'
    }
    if (isMac && token && /^F\d+$/.test(token)) {
      return 'On a Mac keyboard the top-row keys control brightness, volume and so on unless you hold Fn or turn on “Use F1, F2, etc. keys as standard function keys” in System Settings → Keyboard. Holding Fn works: the browser still sees the F-key.'
    }
    if (token && !modifierOf(token) && !isNonTypingKey(token)) {
      return 'A single typing key would stop you typing it. Add a modifier, or use a modifier alone.'
    }
  }
  if (
    !isMac &&
    shortcut.every((token) => modifierOf(token) === 'Meta' || token === 'Meta')
  ) {
    return 'Windows opens the Start menu when you let go of the Windows key on its own. Add another key, or pick a preset.'
  }
  if (isMac && shortcut.includes('Meta') && hasNonModifierKey(shortcut)) {
    return 'On macOS, Chrome does not report releasing a key while ⌘ is held, so recording stops only when you let go of ⌘.'
  }
  return null
}

export interface KeyLike {
  code: string
  repeat?: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  metaKey: boolean
}

/**
 * `press`: the combo just became fully held. `release`: it was held and a key
 * of it was let go. `interrupt`: while it was held another key went down, so
 * the user is typing a different shortcut and the recording should be dropped.
 */
export type HotkeyEdge = 'press' | 'release' | 'interrupt' | null

/**
 * Tracks held keys for one combo.
 *
 * Keyup events get lost (the window loses focus mid-hold; macOS drops keyups
 * while ⌘ is held), so every event also reconciles the held set against the
 * modifier flags it carries, and `reset()` is called on blur. Key-repeat
 * keydowns never produce an edge.
 */
export class HotkeyTracker {
  private held = new Set<string>()
  /** Typing keys of an active combo, still held after its modifier went up. */
  private swallowUntilUp = new Set<string>()
  private active = false

  constructor(
    private shortcut: VoiceShortcut,
    private isMac = isMacPlatform(),
  ) {}

  get isActive(): boolean {
    return this.active
  }

  setShortcut(shortcut: VoiceShortcut): HotkeyEdge {
    this.shortcut = shortcut
    return this.reset()
  }

  keyDown(event: KeyLike): HotkeyEdge {
    this.reconcile(event)
    // macOS reports Caps Lock going on as keydown and off as keyup: held
    // between the two it would block every shortcut. A saved shortcut that
    // uses Caps Lock still tracks it.
    if (
      (this.isMac &&
        event.code === 'CapsLock' &&
        !this.isComboKey(event.code)) ||
      event.repeat
    )
      return null
    this.held.add(event.code)
    if (this.active) {
      if (this.satisfied()) return null
      this.active = false
      return 'interrupt'
    }
    if (this.satisfied()) {
      this.active = true
      for (const code of this.held) {
        if (this.isTypingKey(code)) this.swallowUntilUp.add(code)
      }
      return 'press'
    }
    return null
  }

  keyUp(event: KeyLike): HotkeyEdge {
    this.held.delete(event.code)
    this.swallowUntilUp.delete(event.code)
    this.reconcile(event)
    // macOS never reports keyup for other keys released while ⌘ was down, so
    // letting go of ⌘ clears them as well.
    if (modifierOf(event.code) === 'Meta') {
      for (const code of [...this.held]) {
        if (!modifierOf(code)) {
          this.held.delete(code)
          this.swallowUntilUp.delete(code)
        }
      }
    }
    if (this.active && !this.satisfied()) {
      this.active = false
      return 'release'
    }
    return null
  }

  /** Forget every held key (window blur). Releases an active combo. */
  reset(): HotkeyEdge {
    this.held.clear()
    this.swallowUntilUp.clear()
    if (!this.active) return null
    this.active = false
    return 'release'
  }

  /** Whether this keyboard event belongs to the combo, for preventDefault. */
  isComboKey(code: string): boolean {
    return this.shortcut.some((token) => tokenMatches(token, code))
  }

  /**
   * Whether a typing key of the combo is still physically down, even though
   * the combo is no longer active (its modifier was let go first). Repeats of
   * it must still stay out of the page until its keyup.
   */
  isTypingKeyDown(code: string): boolean {
    return this.swallowUntilUp.has(code)
  }

  private isTypingKey(code: string): boolean {
    return this.shortcut.some(
      (token) =>
        !isModifierToken(token) && !modifierOf(token) && token === code,
    )
  }

  private satisfied(): boolean {
    if (this.shortcut.length === 0) return false
    const held = [...this.held]
    return (
      this.shortcut.every((token) =>
        held.some((code) => tokenMatches(token, code)),
      ) &&
      held.every((code) =>
        this.shortcut.some((token) => tokenMatches(token, code)),
      )
    )
  }

  /** Drop modifiers the event says are no longer down. */
  private reconcile(event: KeyLike): void {
    const flags: Record<ModifierToken, boolean> = {
      Control: event.ctrlKey,
      Alt: event.altKey,
      Shift: event.shiftKey,
      Meta: event.metaKey,
    }
    for (const code of [...this.held]) {
      const family = modifierOf(code)
      if (family && !flags[family] && code !== event.code) {
        this.held.delete(code)
      }
    }
  }
}

/**
 * Whether an event proves that a combo is not held (any more): one of its keys
 * is let go, or a modifier it needs isn't down. For a hold that began where
 * this document could not see it. Mouse events carry the modifiers as well.
 */
export function showsShortcutReleased(
  event: Omit<KeyLike, 'code'> & {
    type: string
    code?: string
    getModifierState?: (key: string) => boolean
  },
  shortcut: VoiceShortcut,
): boolean {
  const { type, code } = event
  if (
    type === 'keyup' &&
    code &&
    shortcut.some((token) => tokenMatches(token, code))
  ) {
    return true
  }
  // Windows can report right Alt, and Ctrl+Alt, as AltGr instead.
  const altGraph = event.getModifierState?.('AltGraph') === true
  const down: Record<ModifierToken, boolean> = {
    Control: event.ctrlKey || altGraph,
    Alt: event.altKey || altGraph,
    Shift: event.shiftKey,
    Meta: event.metaKey,
  }
  return shortcut.some((token) => {
    const family = isModifierToken(token) ? token : modifierOf(token)
    return family !== undefined && !down[family]
  })
}

/**
 * Captures a combo from live key presses for the settings recorder: the combo
 * is the largest set of keys held at once, committed when they are all
 * released. Escape alone cancels.
 */
export class ShortcutCapture {
  private held = new Set<string>()
  private peak: string[] = []

  constructor(private isMac = isMacPlatform()) {}

  keyDown(event: KeyLike): { cancelled: true } | null {
    if (this.isMac && event.code === 'CapsLock') return null
    if (event.code === 'Escape' && this.held.size === 0) {
      return { cancelled: true }
    }
    this.held.add(event.code)
    if (this.held.size >= this.peak.length) this.peak = [...this.held]
    return null
  }

  /** The finished combo once every key is up, otherwise null. */
  keyUp(event: KeyLike): VoiceShortcut | null {
    this.held.delete(event.code)
    // macOS sends no keyup for a key released while ⌘ is down (Space in
    // ⌘⇧Space), so letting go of ⌘ releases those too; and a modifier whose
    // keyup was lost is dropped using the event's flags. Otherwise such a
    // combo would never finish recording.
    if (modifierOf(event.code) === 'Meta') {
      for (const code of [...this.held]) {
        if (!modifierOf(code)) this.held.delete(code)
      }
    }
    const flags: Record<ModifierToken, boolean> = {
      Control: event.ctrlKey,
      Alt: event.altKey,
      Shift: event.shiftKey,
      Meta: event.metaKey,
    }
    for (const code of [...this.held]) {
      const family = modifierOf(code)
      if (family && !flags[family]) this.held.delete(code)
    }
    if (this.held.size > 0 || this.peak.length === 0) return null
    const result = shortcutFromCodes(this.peak)
    this.peak = []
    return result
  }

  /** Keys currently held, for live feedback while recording. */
  get current(): string[] {
    return [...this.held]
  }
}
