import { describe, expect, it } from 'bun:test'
import { platform } from 'node:os'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { clearField, pressCombo, typeText } from './keyboard'

interface KeyEvent {
  type: string
  key?: string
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

  it('other combos carry no editing command', async () => {
    const events: KeyEvent[] = []
    await pressCombo(fakeSession(events), 'Shift+a')
    await pressCombo(fakeSession(events), 'Enter')
    expect(events.some((e) => e.commands)).toBe(false)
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
})
