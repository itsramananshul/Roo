import { afterAll, expect, it, mock } from 'bun:test'

const sent: string[] = []
mock.module('@/lib/voice/hotkeyMessages', () => ({
  sendVoiceMessage: async (_type: string, { phase }: { phase: string }) => {
    sent.push(phase)
    return { panel: 'open' }
  },
}))
mock.module('@/lib/voice/voiceSettings', () => {
  const settings = {
    shortcut: ['Control', 'Space'],
    shortcutEnabled: true,
  }
  return {
    readVoiceSettings: async () => settings,
    voiceSettingsStorage: { watch: () => () => {} },
    withVoiceDefaults: () => settings,
  }
})

const scope = globalThis as unknown as Record<string, unknown>
const before = { window: scope.window, document: scope.document }
type Listener = (event: unknown) => void
const listeners = new Map<string, Listener>()
scope.window = {
  addEventListener: (type: string, listener: Listener) =>
    listeners.set(type, listener),
  removeEventListener: (type: string) => listeners.delete(type),
  top: 1,
}
scope.document = {
  addEventListener: () => {},
  documentElement: {},
}
scope.defineContentScript = (definition: unknown) => definition
afterAll(() => {
  Object.assign(scope, before)
  delete scope.defineContentScript
})

function key(
  type: 'keydown' | 'keyup',
  code: string,
  init: Record<string, unknown> = {},
) {
  const event = {
    type,
    code,
    isTrusted: true,
    repeat: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    prevented: false,
    stopped: false,
    preventDefault() {
      this.prevented = true
    },
    stopPropagation() {
      this.stopped = true
    },
    ...init,
  }
  listeners.get(type)?.(event)
  return event
}

it('keeps swallowing the typing key after its modifier was released first', async () => {
  const script = (await import('@/entrypoints/voice-hotkey.content'))
    .default as unknown as { main: () => Promise<void> }
  await script.main()

  key('keydown', 'ControlLeft', { ctrlKey: true })
  expect(key('keydown', 'Space', { ctrlKey: true }).prevented).toBe(true)
  key('keyup', 'ControlLeft')
  expect(sent).toEqual(['down', 'up'])

  expect(key('keydown', 'Space', { repeat: true }).prevented).toBe(true)
  expect(key('keydown', 'Space', { repeat: true }).prevented).toBe(true)
  key('keyup', 'Space')
  expect(key('keydown', 'Space').prevented).toBe(false)
  key('keyup', 'Space')
  expect(key('keydown', 'Space').prevented).toBe(false)
  expect(key('keydown', 'Space', { repeat: true }).prevented).toBe(false)
  key('keyup', 'Space')
})
