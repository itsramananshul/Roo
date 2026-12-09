/**
 * Key combo parsing for `mac_apps key`: "cmd+shift+s", "return", "option+left".
 * Named keys become macOS virtual key codes (System Events `key code`); a
 * single character goes through `keystroke`, which follows the keyboard layout.
 */

import type { DestructiveKind } from './safety'

const MODIFIERS: Record<string, string> = {
  cmd: 'command down',
  command: 'command down',
  '⌘': 'command down',
  shift: 'shift down',
  '⇧': 'shift down',
  opt: 'option down',
  option: 'option down',
  alt: 'option down',
  '⌥': 'option down',
  ctrl: 'control down',
  control: 'control down',
  '⌃': 'control down',
}

export const KEY_CODES: Record<string, number> = {
  return: 36,
  enter: 36,
  tab: 48,
  space: 49,
  delete: 51,
  backspace: 51,
  escape: 53,
  esc: 53,
  forwarddelete: 117,
  left: 123,
  right: 124,
  down: 125,
  up: 126,
  home: 115,
  end: 119,
  pageup: 116,
  pagedown: 121,
  f1: 122,
  f2: 120,
  f3: 99,
  f4: 118,
  f5: 96,
  f6: 97,
  f7: 98,
  f8: 100,
  f9: 101,
  f10: 109,
  f11: 103,
  f12: 111,
}

export interface KeyCombo {
  modifiers: string[]
  code?: number
  char?: string
  /** Canonical spelling for result text, e.g. "cmd+shift+s". */
  label: string
  /** The bare key name, e.g. "s" or "delete". */
  key: string
}

export function parseKeyCombo(input: string): KeyCombo | { error: string } {
  const parts = input
    .trim()
    .split(/\s*\+\s*/)
    .filter(Boolean)
  if (parts.length === 0) return { error: 'empty key combo' }
  const keyPart = parts.at(-1) as string
  const modifiers: string[] = []
  const labels: string[] = []
  for (const part of parts.slice(0, -1)) {
    const modifier = MODIFIERS[part.toLowerCase()]
    if (!modifier) return { error: `unknown modifier ${JSON.stringify(part)}` }
    if (!modifiers.includes(modifier)) {
      modifiers.push(modifier)
      labels.push(modifier.replace(' down', '').replace('command', 'cmd'))
    }
  }
  const name = keyPart.toLowerCase().replace(/[\s_-]/g, '')
  const code = KEY_CODES[name]
  if (code !== undefined) {
    return {
      modifiers,
      code,
      key: name,
      label: [...labels, name].join('+'),
    }
  }
  if ([...keyPart].length !== 1) {
    return {
      error: `unknown key ${JSON.stringify(keyPart)}; use one character or one of ${Object.keys(KEY_CODES).join(', ')}`,
    }
  }
  const char = keyPart.toLowerCase()
  return { modifiers, char, key: char, label: [...labels, char].join('+') }
}

/** Key combos that delete: cmd+delete (Move to Trash), cmd+shift+delete (Empty Trash). */
export function destructiveKeyCombo(
  combo: KeyCombo,
): DestructiveKind | undefined {
  const deleteKey =
    combo.key === 'delete' ||
    combo.key === 'backspace' ||
    combo.key === 'forwarddelete'
  if (!deleteKey || !combo.modifiers.includes('command down')) return undefined
  return combo.modifiers.includes('shift down') ? 'empty-trash' : 'delete'
}
