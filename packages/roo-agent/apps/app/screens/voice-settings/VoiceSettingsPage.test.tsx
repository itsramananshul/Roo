import { beforeEach, expect, it, mock } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const answer = (data?: unknown, message?: string) => ({
  data,
  isLoading: false,
  error: message ? new Error(message) : null,
})
let local = answer()
let providers = answer()

mock.module('@wxt-dev/storage', () => ({
  storage: { defineItem: () => ({}) },
}))
mock.module('./voice-settings.hooks', () => ({
  useVoiceSettings: () => ({
    settings: {
      version: 2,
      engine: 'auto',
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
  useLocalTranscriptionStatus: () => local,
  useTranscriptionProviders: () => providers,
  useMicPermission: () => 'granted',
  usePrepareLocalTranscription: () => ({}),
  useBrowserSpeechStatus: () => ({}),
}))
mock.module('@/screens/sidepanel/index/VoiceInputButton', () => ({
  VoiceInputButton: () => null,
}))

const { VoiceSettingsPage } = await import('./VoiceSettingsPage')

const NOT_AVAILABLE = 'on-device transcription isn’t available here'
const NOT_CHECKED = 'Roo couldn’t check on-device transcription'
const UNREACHABLE = 'Couldn’t reach Roo’s local server'
const openAi = {
  id: 'p1',
  name: 'OpenAI',
  type: 'openai',
  defaultModel: 'whisper-1',
  isDefault: true,
}

const render = () => renderToStaticMarkup(createElement(VoiceSettingsPage))
const count = (page: string, text: string) => page.split(text).length - 1

beforeEach(() => {
  local = answer()
  providers = answer([openAi])
})

it('shows one error, and no verdict on this computer, without the server', () => {
  local = answer(undefined, 'Failed to fetch')
  providers = answer(undefined, 'Failed to fetch')
  const page = render()
  expect(page).not.toContain(NOT_AVAILABLE)
  expect(count(page, UNREACHABLE)).toBe(1)
  expect(count(page, 'Failed to fetch')).toBe(1)
})

it('does not blame the server when only the on-device check failed', () => {
  local = answer(
    undefined,
    'Couldn’t check on-device transcription (status 500)',
  )
  const page = render()
  expect(page).not.toContain(NOT_AVAILABLE)
  expect(page).not.toContain(UNREACHABLE)
  expect(count(page, NOT_CHECKED)).toBe(1)
})

it('gives no verdict before the server has answered', () => {
  const page = render()
  expect(page).not.toContain(NOT_AVAILABLE)
  expect(page).not.toContain(NOT_CHECKED)
})

it('still says why the provider is used when this computer cannot', () => {
  local = answer({ apple: { available: false }, whisper: { available: false } })
  const page = render()
  expect(count(page, NOT_AVAILABLE)).toBe(1)
  expect(page).not.toContain(NOT_CHECKED)
})
