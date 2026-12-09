import { describe, expect, it, mock } from 'bun:test'

// The storage item needs a web-extension runtime; these tests cover the pure
// defaults and engine resolution only.
mock.module('@wxt-dev/storage', () => ({
  storage: { defineItem: () => ({}) },
}))

const { DEFAULT_VOICE_SETTINGS, resolveVoiceEngine, withVoiceDefaults } =
  await import('./voiceSettings')

describe('voice engine choice', () => {
  it('defaults to this Mac when available, else the provider', () => {
    expect(DEFAULT_VOICE_SETTINGS.engine).toBe('auto')
    expect(resolveVoiceEngine('auto', true)).toBe('local')
    expect(resolveVoiceEngine('auto', false)).toBe('provider')
    // Status not known yet (server unreachable): the provider, as before.
    expect(resolveVoiceEngine('auto', undefined)).toBe('provider')
  })

  it('keeps an explicit choice', () => {
    expect(resolveVoiceEngine('provider', true)).toBe('provider')
    expect(resolveVoiceEngine('whisper', false)).toBe('whisper')
    expect(resolveVoiceEngine('local', false)).toBe('local')
  })

  it('reads the old stored default as auto, once', () => {
    const old = withVoiceDefaults({ engine: 'provider', autoSend: true })
    expect(old.engine).toBe('auto')
    expect(old.autoSend).toBe(true)
    expect(old.version).toBe(2)
    // A provider picked after the upgrade stays picked.
    expect(withVoiceDefaults({ ...old, engine: 'provider' }).engine).toBe(
      'provider',
    )
    expect(withVoiceDefaults({ engine: 'browser' }).engine).toBe('browser')
    expect(withVoiceDefaults(null).engine).toBe('auto')
  })
})
