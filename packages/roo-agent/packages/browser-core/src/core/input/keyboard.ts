import { platform } from 'node:os'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { pasteIntoCodeEditor } from './code-editor'

// Meta (Cmd) on macOS, Control on everything else.
const PLATFORM_MODIFIER = platform() === 'darwin' ? 4 : 2

export interface KeyInfo {
  code: string
  keyCode: number | undefined
  /** The character needs Shift on this key ("?" is Shift and "/"). */
  shift?: boolean
}

const KEY_MAP: Record<string, KeyInfo> = {
  Backspace: { code: 'Backspace', keyCode: 8 },
  Tab: { code: 'Tab', keyCode: 9 },
  Enter: { code: 'Enter', keyCode: 13 },
  Escape: { code: 'Escape', keyCode: 27 },
  Space: { code: 'Space', keyCode: 32 },
  ' ': { code: 'Space', keyCode: 32 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
  End: { code: 'End', keyCode: 35 },
  Home: { code: 'Home', keyCode: 36 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  Insert: { code: 'Insert', keyCode: 45 },
  Delete: { code: 'Delete', keyCode: 46 },
  Shift: { code: 'ShiftLeft', keyCode: 16 },
  Control: { code: 'ControlLeft', keyCode: 17 },
  Alt: { code: 'AltLeft', keyCode: 18 },
  Meta: { code: 'MetaLeft', keyCode: 91 },
  F1: { code: 'F1', keyCode: 112 },
  F2: { code: 'F2', keyCode: 113 },
  F3: { code: 'F3', keyCode: 114 },
  F4: { code: 'F4', keyCode: 115 },
  F5: { code: 'F5', keyCode: 116 },
  F6: { code: 'F6', keyCode: 117 },
  F7: { code: 'F7', keyCode: 118 },
  F8: { code: 'F8', keyCode: 119 },
  F9: { code: 'F9', keyCode: 120 },
  F10: { code: 'F10', keyCode: 121 },
  F11: { code: 'F11', keyCode: 122 },
  F12: { code: 'F12', keyCode: 123 },
}

/**
 * Punctuation keys of a US keyboard: code, key code, the character and the one
 * with Shift. Fields that take only numbers often check the key code (190 for a
 * dot, 189 for a dash), so a key without one is refused there.
 */
const PUNCTUATION_KEYS: ReadonlyArray<[string, number, string, string]> = [
  ['Semicolon', 186, ';', ':'],
  ['Equal', 187, '=', '+'],
  ['Comma', 188, ',', '<'],
  ['Minus', 189, '-', '_'],
  ['Period', 190, '.', '>'],
  ['Slash', 191, '/', '?'],
  ['Backquote', 192, '`', '~'],
  ['BracketLeft', 219, '[', '{'],
  ['Backslash', 220, '\\', '|'],
  ['BracketRight', 221, ']', '}'],
  ['Quote', 222, "'", '"'],
]
const PUNCTUATION = new Map<string, KeyInfo>()
for (const [code, keyCode, plain, shifted] of PUNCTUATION_KEYS) {
  PUNCTUATION.set(plain, { code, keyCode })
  PUNCTUATION.set(shifted, { code, keyCode, shift: true })
}
for (const [digit, char] of [...')!@#$%^&*('].entries()) {
  PUNCTUATION.set(char, {
    code: `Digit${digit}`,
    keyCode: 48 + digit,
    shift: true,
  })
}

/** The US-layout character a key types while Shift is held. */
function shiftedKey(key: string): string | undefined {
  if (key.length !== 1) return undefined
  if (key >= 'a' && key <= 'z') return key.toUpperCase()
  if (key >= 'A' && key <= 'Z') return key
  if (key >= '0' && key <= '9') return ')!@#$%^&*('[Number(key)]
  for (const [, , plain, shifted] of PUNCTUATION_KEYS) {
    if (key === plain) return shifted
  }
  return undefined
}

const KEY_ALIASES: Record<string, string> = {
  Return: 'Enter',
  Esc: 'Escape',
  Del: 'Delete',
  Ctrl: 'Control',
  Cmd: 'Meta',
  Command: 'Meta',
  Option: 'Alt',
  Left: 'ArrowLeft',
  Right: 'ArrowRight',
  Up: 'ArrowUp',
  Down: 'ArrowDown',
}

const KEY_NORMALIZE = new Map<string, string>()
for (const key of Object.keys(KEY_MAP))
  KEY_NORMALIZE.set(key.toLowerCase(), key)
for (const [alias, canonical] of Object.entries(KEY_ALIASES)) {
  KEY_NORMALIZE.set(alias.toLowerCase(), canonical)
}

// A real space key carries key ' ', which is what buttons and pages check for.
export function normalizeKey(key: string): string {
  if (KEY_MAP[key]) return key === 'Space' ? ' ' : key
  const normalized = KEY_NORMALIZE.get(key.toLowerCase()) ?? key
  return normalized === 'Space' ? ' ' : normalized
}

const VALID_NAMED_KEYS = Object.keys(KEY_MAP).filter((k) => k.length > 1)

function validateKey(key: string): void {
  if (KEY_MAP[key] || key.length === 1) return
  const aliases = Object.entries(KEY_ALIASES)
    .map(([alias, canonical]) => `${alias} → ${canonical}`)
    .join(', ')
  throw new Error(
    `Unknown key: "${key}". Valid keys: ${VALID_NAMED_KEYS.join(', ')}, ` +
      `single characters (a-z, A-Z, 0-9, symbols). Aliases: ${aliases}`,
  )
}

const KEY_TEXT: Record<string, string> = {
  Enter: '\r',
  Tab: '\t',
  Space: ' ',
  ' ': ' ',
}

export function getCharText(key: string): string {
  if (KEY_TEXT[key]) return KEY_TEXT[key]
  return key.length === 1 ? key : ''
}

const MODIFIER_BIT: Record<string, number> = {
  Alt: 1,
  Control: 2,
  Meta: 4,
  Shift: 8,
}

export function getKeyInfo(key: string): KeyInfo {
  if (KEY_MAP[key]) return KEY_MAP[key]
  if (key.length === 1) {
    if (key >= 'a' && key <= 'z') {
      return {
        code: `Key${key.toUpperCase()}`,
        keyCode: key.toUpperCase().charCodeAt(0),
      }
    }
    if (key >= 'A' && key <= 'Z')
      return { code: `Key${key}`, keyCode: key.charCodeAt(0) }
    if (key >= '0' && key <= '9')
      return { code: `Digit${key}`, keyCode: key.charCodeAt(0) }
    const punctuation = PUNCTUATION.get(key)
    if (punctuation) return punctuation
  }
  return { code: key, keyCode: undefined }
}

export function modifierBitmask(modifiers: string[]): number {
  let mask = 0
  for (const mod of modifiers) mask |= MODIFIER_BIT[mod] ?? 0
  return mask
}

/** Types literal text with key presses. Several lines go into a code editor in one piece. */
export async function typeText(
  session: ProtocolApi,
  text: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted()
  if (await pasteIntoCodeEditor(session, text)) return
  await pressKeysFor(session, text, signal)
}

/**
 * Types literal text character-by-character, emitting keydown/keypress/keyup so frameworks
 * observe it. The character travels on the keydown, as for a real key: a page that cancels the
 * keydown (an editor inserting its own line on Enter) then gets no character either, while a
 * `char` event of its own is typed regardless. Characters without a key on a US keyboard (an
 * accent, an emoji) keep that separate event: a page can only cancel their keydown by mistake.
 * Stops between characters once `signal` aborts: the tool call that started the typing has
 * been stopped or abandoned, and typing on unseen would interleave with the next call's text.
 * A tab is the Tab key, which moves on to the next field or cell; with `tabsAsText` it goes into
 * the field like any other character.
 */
export async function pressKeysFor(
  session: ProtocolApi,
  text: string,
  signal?: AbortSignal,
  opts: { tabsAsText?: boolean } = {},
): Promise<void> {
  // "\r" alone is Enter's text, so "\r\n" would otherwise type two new lines.
  for (const char of text.replace(/\r\n?/g, '\n')) {
    signal?.throwIfAborted()
    if (char === '\t' && opts.tabsAsText) {
      await session.Input.insertText({ text: char })
      continue
    }
    const isNewline = char === '\n'
    const key = isNewline ? 'Enter' : char
    const info = getKeyInfo(key)
    const hasKey = info.keyCode !== undefined
    const text = isNewline ? '\r' : char
    const event = {
      key,
      code: info.code,
      windowsVirtualKeyCode: info.keyCode,
      ...(info.shift && { modifiers: MODIFIER_BIT.Shift }),
    }
    await session.Input.dispatchKeyEvent({
      type: 'keyDown',
      ...event,
      ...(hasKey && { text }),
    })
    if (!hasKey) {
      await session.Input.dispatchKeyEvent({ type: 'char', text, key })
    }
    await session.Input.dispatchKeyEvent({ type: 'keyUp', ...event })
  }
}

/**
 * Select-all + backspace, using the platform's primary modifier. The explicit `selectAll`
 * editing command is what makes it work on macOS: Blink maps Ctrl+A to SelectAll only off
 * the Mac (editing_behavior.cc) and leaves Cmd+A to the browser's menu, which CDP-injected
 * keys never reach. Selecting all twice elsewhere is harmless.
 */
export async function clearField(session: ProtocolApi): Promise<void> {
  await session.Input.dispatchKeyEvent({
    type: 'keyDown',
    key: 'a',
    code: 'KeyA',
    modifiers: PLATFORM_MODIFIER,
    windowsVirtualKeyCode: 65,
    commands: ['selectAll'],
  })
  await session.Input.dispatchKeyEvent({
    type: 'keyUp',
    key: 'a',
    code: 'KeyA',
    modifiers: PLATFORM_MODIFIER,
    windowsVirtualKeyCode: 65,
  })
  await session.Input.dispatchKeyEvent({
    type: 'keyDown',
    key: 'Backspace',
    code: 'Backspace',
    windowsVirtualKeyCode: 8,
  })
  await session.Input.dispatchKeyEvent({
    type: 'keyUp',
    key: 'Backspace',
    code: 'Backspace',
    windowsVirtualKeyCode: 8,
  })
}

function parseKeyCombo(input: string): { key: string; modifiers: string[] } {
  const parts: string[] = []
  let current = ''
  for (const ch of input) {
    if (ch === '+' && current) {
      parts.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  if (current) parts.push(current)
  if (parts.length === 0) throw new Error('Empty key input')
  return { key: parts[parts.length - 1], modifiers: parts.slice(0, -1) }
}

const { Alt, Control, Meta, Shift } = MODIFIER_BIT

/**
 * Editing commands for keys that Blink leaves to the menus and the text system
 * of macOS (editing_behavior.cc). Neither sees keys sent over CDP, so without
 * the command these do nothing there. Word movements work without one.
 */
const MAC_COMMANDS: ReadonlyMap<string, string> = new Map(
  (
    [
      [Meta, 'a', 'selectAll'],
      [Meta, 'c', 'copy'],
      [Meta, 'v', 'paste'],
      [Meta | Shift, 'v', 'pasteAndMatchStyle'],
      [Meta, 'x', 'cut'],
      [Meta, 'z', 'undo'],
      [Meta | Shift, 'z', 'redo'],
      [Meta, 'Backspace', 'deleteToBeginningOfLine'],
      [Meta, 'ArrowLeft', 'moveToLeftEndOfLine'],
      [Meta | Shift, 'ArrowLeft', 'moveToLeftEndOfLineAndModifySelection'],
      [Meta, 'ArrowRight', 'moveToRightEndOfLine'],
      [Meta | Shift, 'ArrowRight', 'moveToRightEndOfLineAndModifySelection'],
      [Meta, 'ArrowUp', 'moveToBeginningOfDocument'],
      [Meta | Shift, 'ArrowUp', 'moveToBeginningOfDocumentAndModifySelection'],
      [Meta, 'ArrowDown', 'moveToEndOfDocument'],
      [Meta | Shift, 'ArrowDown', 'moveToEndOfDocumentAndModifySelection'],
      [Alt | Shift, 'ArrowUp', 'moveParagraphBackwardAndModifySelection'],
      [Alt | Shift, 'ArrowDown', 'moveParagraphForwardAndModifySelection'],
    ] as const
  ).map(([modifiers, key, command]) => [`${modifiers} ${key}`, command]),
)

/** The command a combo needs spelled out; elsewhere only select-all has one. */
export function editingCommand(
  modifiers: number,
  key: string,
  os: NodeJS.Platform = platform(),
): string | undefined {
  const name = key.length === 1 ? key.toLowerCase() : key
  if (os === 'darwin') return MAC_COMMANDS.get(`${modifiers} ${name}`)
  return modifiers === Control && name === 'a' ? 'selectAll' : undefined
}

/** Presses a key or combo like "Enter" / "Control+a" / "Meta+Shift+z". */
export async function pressCombo(
  session: ProtocolApi,
  key: string,
  os: NodeJS.Platform = platform(),
): Promise<void> {
  const parsed = parseKeyCombo(key)
  const mainKey = normalizeKey(parsed.key)
  const modifiers = parsed.modifiers.map(normalizeKey)

  validateKey(mainKey)
  for (const mod of modifiers) validateKey(mod)

  const modBitmask = modifierBitmask(modifiers)
  for (const mod of modifiers) {
    const info = getKeyInfo(mod)
    await session.Input.dispatchKeyEvent({
      type: 'keyDown',
      key: mod,
      code: info.code,
      windowsVirtualKeyCode: info.keyCode,
    })
  }

  // Shift turns a letter into its capital and a key into its shifted symbol.
  const shifted = modBitmask & Shift ? shiftedKey(mainKey) : undefined
  const keyName = shifted ?? mainKey
  const mainInfo = getKeyInfo(keyName)
  const command = editingCommand(modBitmask, mainKey, os)
  // Control/Alt/Meta suppress character generation; Shift does not.
  const suppressChar = modifiers.some(
    (m) => m === 'Control' || m === 'Alt' || m === 'Meta',
  )
  const text = suppressChar ? '' : getCharText(keyName)
  // "?" alone is Shift and "/"; a combo names its own modifiers.
  const mainModifiers =
    mainInfo.shift && modBitmask === 0 ? MODIFIER_BIT.Shift : modBitmask

  await session.Input.dispatchKeyEvent({
    type: 'keyDown',
    key: keyName,
    code: mainInfo.code,
    modifiers: mainModifiers,
    windowsVirtualKeyCode: mainInfo.keyCode,
    ...(text && { text }),
    ...(command && { commands: [command] }),
  })
  await session.Input.dispatchKeyEvent({
    type: 'keyUp',
    key: keyName,
    code: mainInfo.code,
    modifiers: mainModifiers,
    windowsVirtualKeyCode: mainInfo.keyCode,
  })

  for (const mod of modifiers.reverse()) {
    const info = getKeyInfo(mod)
    await session.Input.dispatchKeyEvent({
      type: 'keyUp',
      key: mod,
      code: info.code,
      windowsVirtualKeyCode: info.keyCode,
    })
  }
}
