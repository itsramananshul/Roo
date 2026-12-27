import { describe, expect, it } from 'bun:test'
import { platform } from 'node:os'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { clearField, pressCombo, typeText } from './keyboard'

interface KeyEvent {
  type: string
  key?: string
  code?: string
  text?: string
  windowsVirtualKeyCode?: number
  modifiers?: number
  commands?: string[]
}

function fakeSession(events: KeyEvent[]): ProtocolApi {
  return {
    Input: {
      dispatchKeyEvent: async (event: KeyEvent) => {
        events.push(event)
      },
    },
  } as unknown as ProtocolApi
}

// macOS Blink leaves Cmd+A to the browser menu, which CDP keys never reach:
// without the explicit editing command nothing is selected and a fill types
// into the old text.
describe('select-all over CDP', () => {
  it('clearField sends the selectAll editing command before Backspace', async () => {
    const events: KeyEvent[] = []
    await clearField(fakeSession(events))
    const selectAll = events.findIndex((e) => e.commands?.includes('selectAll'))
    const backspace = events.findIndex(
      (e) => e.type === 'keyDown' && e.key === 'Backspace',
    )
    expect(selectAll).toBe(0)
    expect(backspace).toBeGreaterThan(selectAll)
  })

  it('press of the platform select-all combo carries the command', async () => {
    const events: KeyEvent[] = []
    const combo = platform() === 'darwin' ? 'Meta+a' : 'Control+a'
    await pressCombo(fakeSession(events), combo)
    const main = events.find((e) => e.type === 'keyDown' && e.key === 'a')
    expect(main?.commands).toEqual(['selectAll'])
  })

  it('sends the command with the keys macOS leaves to its menus', async () => {
    const pressed = async (combo: string, os: NodeJS.Platform) => {
      const events: KeyEvent[] = []
      await pressCombo(fakeSession(events), combo, os)
      return events.flatMap((e) => e.commands ?? [])
    }
    const expected = {
      'Meta+z': 'undo',
      'Meta+Shift+z': 'redo',
      'Shift+Cmd+Z': 'redo',
      'Meta+x': 'cut',
      'Meta+c': 'copy',
      'Meta+v': 'paste',
      'Meta+Shift+v': 'pasteAndMatchStyle',
      'Meta+a': 'selectAll',
      'Meta+Left': 'moveToLeftEndOfLine',
      'Meta+ArrowRight': 'moveToRightEndOfLine',
      'Meta+Shift+ArrowLeft': 'moveToLeftEndOfLineAndModifySelection',
      'Meta+ArrowUp': 'moveToBeginningOfDocument',
      'Meta+Shift+ArrowDown': 'moveToEndOfDocumentAndModifySelection',
      'Meta+Backspace': 'deleteToBeginningOfLine',
      'Alt+Shift+ArrowUp': 'moveParagraphBackwardAndModifySelection',
    }
    for (const [combo, command] of Object.entries(expected)) {
      expect([combo, ...(await pressed(combo, 'darwin'))]).toEqual([
        combo,
        command,
      ])
      expect([combo, ...(await pressed(combo, 'win32'))]).toEqual([combo])
    }
    // The page's engine knows these itself, on every system.
    for (const combo of ['Alt+ArrowLeft', 'Alt+Backspace', 'Meta+b', 'z']) {
      expect(await pressed(combo, 'darwin')).toEqual([])
    }
    for (const combo of ['Control+z', 'Control+c', 'Control+ArrowLeft']) {
      expect(await pressed(combo, 'win32')).toEqual([])
    }
    expect(await pressed('Control+a', 'win32')).toEqual(['selectAll'])
  })

  it('other combos carry no editing command', async () => {
    const events: KeyEvent[] = []
    await pressCombo(fakeSession(events), 'Shift+a')
    await pressCombo(fakeSession(events), 'Enter')
    expect(events.some((e) => e.commands)).toBe(false)
  })
})

describe('the Space key', () => {
  it('is the space character whichever way it is named', async () => {
    for (const combo of ['Space', 'space', 'Shift+Space', ' ']) {
      const events: KeyEvent[] = []
      await pressCombo(fakeSession(events), combo)
      const main = events.find((e) => e.type === 'keyDown' && e.key !== 'Shift')
      expect(main?.key).toBe(' ')
      expect(main?.code).toBe('Space')
      expect(main?.windowsVirtualKeyCode).toBe(32)
    }
  })
})

describe('pressing a key with Shift', () => {
  async function mainKey(combo: string) {
    const events: KeyEvent[] = []
    await pressCombo(fakeSession(events), combo)
    const modifiers = new Set(['Shift', 'Control', 'Alt', 'Meta'])
    return events.find(
      (e) => e.type === 'keyDown' && !modifiers.has(e.key ?? ''),
    )
  }

  it('types the shifted letter or symbol', async () => {
    expect(await mainKey('Shift+a')).toMatchObject({
      key: 'A',
      code: 'KeyA',
      text: 'A',
      modifiers: 8,
      windowsVirtualKeyCode: 65,
    })
    expect(await mainKey('Shift+1')).toMatchObject({
      key: '!',
      code: 'Digit1',
      text: '!',
      modifiers: 8,
      windowsVirtualKeyCode: 49,
    })
    expect(await mainKey('Shift+;')).toMatchObject({
      key: ':',
      code: 'Semicolon',
      text: ':',
      modifiers: 8,
    })
    expect(await mainKey('Shift+/')).toMatchObject({
      key: '?',
      code: 'Slash',
      text: '?',
      modifiers: 8,
      windowsVirtualKeyCode: 191,
    })
  })

  it('still sends the uppercase key when Control is held too', async () => {
    expect(await mainKey('Control+Shift+a')).toMatchObject({
      key: 'A',
      code: 'KeyA',
      modifiers: 10,
    })
    expect((await mainKey('Control+Shift+a'))?.text).toBeUndefined()
  })
})

describe('typeText', () => {
  it('types a Windows line ending as one new line', async () => {
    const events: KeyEvent[] = []
    await typeText(fakeSession(events), 'a\r\nb')
    expect(
      events.filter((e) => e.type === 'keyDown').map((e) => e.key),
    ).toEqual(['a', 'Enter', 'b'])
  })

  // An editor that handles a key itself cancels its keydown (ProseMirror on
  // Enter). The browser then drops the character that key would have typed,
  // but a separate `char` event is typed regardless: every new line came twice.
  it('sends each character with its keydown, not as an event of its own', async () => {
    const events: KeyEvent[] = []
    await typeText(fakeSession(events), 'a\nb')
    expect(events.filter((e) => e.type === 'char')).toEqual([])
    expect(
      events.filter((e) => e.type === 'keyDown').map((e) => [e.key, e.text]),
    ).toEqual([
      ['a', 'a'],
      ['Enter', '\r'],
      ['b', 'b'],
    ])
  })

  /** What a field keeps whose keydown handler cancels every key `allows` refuses. */
  async function typeInto(
    text: string,
    allows: (keyCode: number, shift: boolean) => boolean,
  ): Promise<string> {
    let held = ''
    const session = {
      Input: {
        dispatchKeyEvent: async (e: KeyEvent) => {
          const shift = ((e.modifiers ?? 0) & 8) !== 0
          const cancelled =
            e.type === 'keyDown' && !allows(e.windowsVirtualKeyCode ?? 0, shift)
          if (e.text && !cancelled) held += e.text
        },
      },
    } as unknown as ProtocolApi
    await typeText(session, text)
    return held
  }

  it('gets past a field that only takes the key codes of numbers', async () => {
    const digits = (code: number, shift: boolean) =>
      !shift && ((code >= 48 && code <= 57) || (code >= 96 && code <= 105))
    const numeric = (code: number, shift: boolean) =>
      digits(code, shift) || [8, 9, 46, 110, 188, 189, 190, 191].includes(code)
    expect(await typeInto('12.50', numeric)).toBe('12.50')
    expect(await typeInto('-5', numeric)).toBe('-5')
    expect(await typeInto('03/04/2026', numeric)).toBe('03/04/2026')
    expect(await typeInto('555-123-4567', numeric)).toBe('555-123-4567')
    // "$" is Shift and 4: such a field must not take it for a 4.
    expect(await typeInto('$40', numeric)).toBe('40')
  })

  it('still types characters that no US key has', async () => {
    const letters = (code: number) => code >= 65 && code <= 90
    expect(await typeInto('José', letters)).toBe('José')
  })
})
