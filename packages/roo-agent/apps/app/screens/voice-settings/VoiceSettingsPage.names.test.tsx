import { expect, it, mock } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const answer = (data?: unknown) => ({ data, isLoading: false, error: null })

mock.module('@wxt-dev/storage', () => ({
  storage: { defineItem: () => ({}) },
}))
mock.module('./voice-settings.hooks', () => ({
  useVoiceSettings: () => ({
    settings: {
      version: 2,
      engine: 'provider',
      shortcut: ['AltRight'],
      shortcutEnabled: true,
      autoSend: false,
      language: 'en-US',
      providerId: null,
      model: '',
    },
    loaded: true,
    update: () => {},
  }),
  useLocalTranscriptionStatus: () => answer(),
  useTranscriptionProviders: () =>
    answer([
      {
        id: 'p1',
        name: 'OpenAI',
        type: 'openai',
        defaultModel: 'whisper-1',
        isDefault: true,
      },
    ]),
  useMicPermission: () => 'granted',
  usePrepareLocalTranscription: () => ({}),
  useBrowserSpeechStatus: () => ({}),
}))
mock.module('@/screens/sidepanel/index/VoiceInputButton', () => ({
  VoiceInputButton: () => null,
}))

const { VoiceSettingsPage } = await import('./VoiceSettingsPage')

it('names the speech engine and provider lists for screen readers', () => {
  const page = renderToStaticMarkup(createElement(VoiceSettingsPage))
  expect(page).toContain('aria-label="Speech engine"')
  expect(page).toContain('aria-label="Transcription provider"')
})

it('tells screen readers which shortcut is chosen', () => {
  const page = renderToStaticMarkup(createElement(VoiceSettingsPage))
  expect(page).toMatch(/aria-pressed="true"[^>]*>[\s\S]*?Option/)
  expect(page).toContain('aria-pressed="false"')
})
