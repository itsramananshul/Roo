import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
  mock,
} from 'bun:test'
import { HOTKEY_MIN_HOLD_MS } from './pushToTalk'

/** What the script on the page reports, in order. */
let sent: string[] = []
mock.module('./hotkeyMessages', () => ({
  sendVoiceMessage: async (_name: string, { phase }: { phase: string }) => {
    sent.push(phase)
    return { panel: 'open' }
  },
}))
mock.module('./voiceSettings', () => {
  const settings = { shortcut: ['AltRight'], shortcutEnabled: true }
  return {
    readVoiceSettings: async () => settings,
    voiceSettingsStorage: { watch: () => () => {} },
    withVoiceDefaults: () => settings,
  }
})

const page = new EventTarget()
const key = (
  type: 'keydown' | 'keyup',
  code: string,
  held: { altKey?: boolean; ctrlKey?: boolean } = {},
) =>
  page.dispatchEvent(
    Object.assign(new Event(type), {
      code,
      repeat: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      ...held,
    }),
  )
const wait = (ms: number) => jest.advanceTimersByTime(ms)

beforeAll(async () => {
  Object.assign(globalThis, {
    window: page,
    document: new EventTarget(),
    defineContentScript: (script: unknown) => script,
  })
  const { default: script } = await import('@/entrypoints/voice-hotkey.content')
  await (script as unknown as { main: () => Promise<void> }).main()
  jest.useFakeTimers()
})
afterAll(() => {
  jest.useRealTimers()
})
beforeEach(() => {
  page.dispatchEvent(new Event('blur'))
  sent = []
})

describe('the hold-to-talk key on a page', () => {
  it('never counts as held when a character is typed with it', () => {
    key('keydown', 'AltRight', { altKey: true })
    wait(HOTKEY_MIN_HOLD_MS - 1)
    key('keydown', 'KeyL', { altKey: true })
    wait(5000)
    key('keyup', 'KeyL', { altKey: true })
    key('keyup', 'AltRight')
    wait(5000)
    expect(sent).toEqual(['down', 'cancel'])
  })

  it('never counts as held when AltGr types a character on Windows', () => {
    // Windows sends a Ctrl press ahead of AltGr, and neither flag with it.
    key('keydown', 'ControlLeft', { ctrlKey: true })
    key('keydown', 'AltRight')
    wait(110)
    key('keydown', 'KeyQ')
    wait(5000)
    expect(sent).toEqual(['down', 'cancel'])
  })

  it('counts as held once it has been down alone for a moment', () => {
    key('keydown', 'AltRight', { altKey: true })
    wait(HOTKEY_MIN_HOLD_MS)
    key('keyup', 'AltRight')
    expect(sent).toEqual(['down', 'held', 'up'])
  })

  it('cancels when another key follows late', () => {
    key('keydown', 'AltRight', { altKey: true })
    wait(HOTKEY_MIN_HOLD_MS)
    key('keydown', 'KeyL', { altKey: true })
    expect(sent).toEqual(['down', 'held', 'cancel'])
  })

  it('tells the panel that it lost the focus only after a hold', () => {
    key('keydown', 'AltRight', { altKey: true })
    page.dispatchEvent(new Event('blur'))
    wait(5000)
    key('keydown', 'AltRight', { altKey: true })
    wait(HOTKEY_MIN_HOLD_MS)
    page.dispatchEvent(new Event('blur'))
    expect(sent).toEqual(['down', 'cancel', 'down', 'held', 'blur'])
  })
})
