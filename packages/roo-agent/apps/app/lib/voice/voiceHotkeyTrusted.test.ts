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

type Listener = (event: unknown) => void
const listeners = new Map<string, Listener>()
const scope = globalThis as unknown as Record<string, unknown>
const before = { window: scope.window, document: scope.document }
scope.window = {
  addEventListener: (type: string, listener: Listener) =>
    listeners.set(type, listener),
  removeEventListener: () => {},
}
scope.document = {
  visibilityState: 'hidden',
  addEventListener: (type: string, listener: Listener) =>
    listeners.set(type, listener),
}
scope.defineContentScript = (definition: unknown) => definition
afterAll(() => {
  Object.assign(scope, before)
  delete scope.defineContentScript
})

const key = (type: 'keydown' | 'keyup', isTrusted: boolean) =>
  listeners.get(type)?.({
    code: 'AltRight',
    isTrusted,
    altKey: type === 'keydown',
    ctrlKey: false,
    shiftKey: false,
    metaKey: false,
  })

it('runs in frames that have no address of their own', async () => {
  const script = (await import('@/entrypoints/voice-hotkey.content'))
    .default as unknown as {
    allFrames?: boolean
    matchAboutBlank?: boolean
    matchOriginAsFallback?: boolean
  }
  expect(script).toMatchObject({
    allFrames: true,
    matchAboutBlank: true,
    matchOriginAsFallback: true,
  })
})

it('listens to the keyboard, not to keys the page makes up', async () => {
  const script = (await import('@/entrypoints/voice-hotkey.content'))
    .default as unknown as { main: () => Promise<void> }
  await script.main()

  key('keydown', false)
  key('keyup', false)
  expect(sent).toEqual([])

  key('keydown', true)
  key('keyup', false)
  expect(sent).toEqual(['down'])
  key('keyup', true)
  expect(sent).toEqual(['down', 'up'])
})

it('goes on when the page makes up a loss of focus during a real press', () => {
  sent.length = 0
  key('keydown', true)
  listeners.get('blur')?.({ isTrusted: false })
  listeners.get('visibilitychange')?.({ isTrusted: false })
  expect(sent).toEqual(['down'])

  listeners.get('blur')?.({ isTrusted: true })
  key('keydown', true)
  listeners.get('visibilitychange')?.({ isTrusted: true })
  expect(sent).toEqual(['down', 'blur', 'down', 'blur'])
})
