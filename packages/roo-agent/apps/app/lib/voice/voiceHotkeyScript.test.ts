import { afterAll, expect, it, mock } from 'bun:test'

const sent: string[] = []
mock.module('@/lib/voice/hotkeyMessages', () => ({
  sendVoiceMessage: async (_type: string, { phase }: { phase: string }) => {
    sent.push(phase)
    return { panel: 'open' }
  },
}))
mock.module('@/lib/voice/voiceSettings', () => {
  const settings = { shortcut: ['AltRight'], shortcutEnabled: true }
  return {
    readVoiceSettings: async () => settings,
    voiceSettingsStorage: { watch: () => () => {} },
    withVoiceDefaults: () => settings,
  }
})

const scope = globalThis as unknown as Record<string, unknown>
const before = { window: scope.window, document: scope.document }
const page = new EventTarget()
scope.window = page
scope.document = new EventTarget()
scope.defineContentScript = (definition: unknown) => definition
afterAll(() => {
  Object.assign(scope, before)
  delete scope.defineContentScript
})

const input = (type: string, init: Record<string, unknown> = {}) =>
  page.dispatchEvent(
    Object.assign(
      new Event(type),
      { ctrlKey: false, altKey: false, shiftKey: false, metaKey: false },
      init,
    ),
  )

it('tells the panel when the pointer shows a lost release', async () => {
  const script = (await import('@/entrypoints/voice-hotkey.content'))
    .default as unknown as { main: () => Promise<void> }
  await script.main()

  input('keydown', { code: 'AltRight', altKey: true })
  input('blur')
  // Still held, going by the pointer.
  input('pointermove', { altKey: true })
  expect(sent).toEqual(['down', 'blur'])

  input('pointermove')
  input('pointermove')
  expect(sent).toEqual(['down', 'blur', 'cancel'])
})
