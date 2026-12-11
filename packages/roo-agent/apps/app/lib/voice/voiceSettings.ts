import { storage } from '@wxt-dev/storage'
import { DEFAULT_VOICE_SHORTCUT, type VoiceShortcut } from './shortcut'

/**
 * Which recogniser turns speech into text.
 *
 * - `local`: this Mac's own speech model (Apple SpeechAnalyzer, through the
 *   server's `roo-transcribe` helper). No network, no cost.
 * - `provider`: the panel records audio and the local server sends it to the
 *   `/audio/transcriptions` endpoint of one of the user's AI providers.
 * - `whisper`: a whisper.cpp install the server detected on this machine.
 * - `browser`: Chrome's built-in SpeechRecognition (on-device when the browser
 *   offers a model, else Google's online service). Gives live interim text, but
 *   Chromium builds without Google's API keys return no transcript.
 * - `auto`: never chosen by hand. `local` when the server says this Mac can
 *   transcribe, else `provider` (see resolveVoiceEngine).
 */
export type VoiceEngineId =
  | 'auto'
  | 'local'
  | 'provider'
  | 'whisper'
  | 'browser'

/** An engine that actually runs: `auto` resolved. */
export type ConcreteVoiceEngine = Exclude<VoiceEngineId, 'auto'>

/** Engines whose recording is uploaded to the local server as a file. */
export type RecordingTarget = 'local' | 'provider' | 'whisper'

export interface VoiceSettings {
  /** Bumped when a stored default must be re-read; see withVoiceDefaults. */
  version: number
  engine: VoiceEngineId
  /** Hold-to-talk combo; see lib/voice/shortcut.ts for the token format. */
  shortcut: VoiceShortcut
  shortcutEnabled: boolean
  /** Send the message as soon as a held key or button is released. */
  autoSend: boolean
  /** BCP 47 tag; empty means the browser's language. */
  language: string
  /** Provider for `provider` transcription; null lets the server choose. */
  providerId: string | null
  /** Transcription model; empty uses the provider type's default, if any. */
  model: string
}

const VOICE_SETTINGS_VERSION = 2

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  version: VOICE_SETTINGS_VERSION,
  engine: 'auto',
  shortcut: DEFAULT_VOICE_SHORTCUT,
  shortcutEnabled: true,
  autoSend: false,
  language: '',
  providerId: null,
  model: '',
}

/**
 * Local (not sync) storage: the voice-hotkey content script reads it too, and
 * the provider id only means something on this machine's server.
 */
export const voiceSettingsStorage = storage.defineItem<VoiceSettings>(
  'local:voice.settings',
  { fallback: DEFAULT_VOICE_SETTINGS },
)

/**
 * Fills fields added after the value was first stored. Settings saved before
 * version 2 hold `engine: 'provider'` because that was the only default (any
 * save wrote the whole object), so for them it means "the default" and becomes
 * `auto`: this Mac when it can transcribe, else the provider as before.
 */
export function withVoiceDefaults(
  value: Partial<VoiceSettings> | null | undefined,
): VoiceSettings {
  const merged = { ...DEFAULT_VOICE_SETTINGS, ...(value ?? {}) }
  if ((value?.version ?? 1) < VOICE_SETTINGS_VERSION) {
    if (merged.engine === 'provider') merged.engine = 'auto'
    merged.version = VOICE_SETTINGS_VERSION
  }
  return merged
}

/** What `auto` means right now: this Mac when available, else the provider. */
/** Whether Roo runs on a Mac: decides key names and what "this Mac" says. */
export function isMacPlatform(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    navigator.platform.toUpperCase().includes('MAC')
  )
}

/** The on-device engine's name: this Mac, or this PC. */
export function localEngineLabel(isMac: boolean): string {
  return isMac ? 'This Mac (on-device)' : 'This PC (on-device)'
}

export function resolveVoiceEngine(
  engine: VoiceEngineId,
  localAvailable: boolean | undefined,
): ConcreteVoiceEngine {
  if (engine !== 'auto') return engine
  return localAvailable ? 'local' : 'provider'
}

export async function readVoiceSettings(): Promise<VoiceSettings> {
  return withVoiceDefaults(await voiceSettingsStorage.getValue())
}

export async function updateVoiceSettings(
  patch: Partial<VoiceSettings>,
): Promise<void> {
  const current = await readVoiceSettings()
  await voiceSettingsStorage.setValue({ ...current, ...patch })
}

export function resolveVoiceLanguage(settings: VoiceSettings): string {
  return settings.language.trim() || navigator.language || 'en-US'
}
