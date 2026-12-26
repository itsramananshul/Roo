import { getAgentServerUrl } from '@/lib/browser/helpers'
import { VoiceError, type VoiceErrorCode } from './engines/types'
import type { RecordingTarget } from './voiceSettings'

/**
 * Client for the local server's /transcribe route (apps/server
 * src/api/routes/transcribe.ts), which transcribes on this machine or forwards
 * audio to the user's chosen AI provider. Shapes mirror that route; it is not
 * in the typed RPC client because the upload is multipart.
 */

/** Mirrors LocalTranscriptionStatus in apps/server local-transcription.ts. */
export interface LocalTranscriptionStatus {
  platform: string
  apple: {
    available: boolean
    reason?: string
    engine?: 'speech-analyzer' | 'sf-speech' | 'whisper'
    locale?: string | null
    requestedLocale?: string
    modelStatus:
      | 'installed'
      | 'not-installed'
      | 'downloading'
      | 'unsupported'
      | 'unknown'
    installedLocales: string[]
    permission: {
      required: boolean
      status:
        | 'authorized'
        | 'denied'
        | 'restricted'
        | 'not-determined'
        | 'unknown'
    }
    download: {
      state: 'idle' | 'downloading' | 'done' | 'failed'
      locale?: string
      fraction?: number
      error?: string
    }
  }
  whisper: {
    available: boolean
    binary: string | null
    model: string | null
    reason?: string
  }
}

export async function fetchLocalTranscriptionStatus(
  baseUrl: string,
  language: string,
): Promise<LocalTranscriptionStatus> {
  const query = language ? `?language=${encodeURIComponent(language)}` : ''
  const response = await fetch(`${baseUrl}/transcribe/local/status${query}`)
  if (!response.ok) {
    throw new Error(
      `Couldn’t check on-device transcription (status ${response.status})`,
    )
  }
  return (await response.json()) as LocalTranscriptionStatus
}

let availabilityCache: { at: number; language: string; value: boolean } | null =
  null
const AVAILABILITY_CACHE_MS = 30_000

/**
 * Whether this Mac can transcribe on-device, for the `auto` engine. Briefly
 * cached so holding the key repeatedly doesn't ask each time; unknown (server
 * unreachable) counts as unavailable, so `auto` falls back to the provider.
 */
export async function isLocalTranscriptionAvailable(
  language: string,
): Promise<boolean> {
  const now = Date.now()
  if (
    availabilityCache &&
    availabilityCache.language === language &&
    now - availabilityCache.at < AVAILABILITY_CACHE_MS
  ) {
    return availabilityCache.value
  }
  try {
    const status = await fetchLocalTranscriptionStatus(
      await getAgentServerUrl(),
      language,
    )
    availabilityCache = { at: now, language, value: status.apple.available }
    return status.apple.available
  } catch {
    return false
  }
}

/** Starts the one-time model download; progress shows in the status. */
export async function prepareLocalTranscription(
  baseUrl: string,
  language: string,
): Promise<void> {
  const response = await fetch(`${baseUrl}/transcribe/local/prepare`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ language }),
  })
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as {
      error?: string
    }
    throw new Error(
      body.error ?? `Couldn’t start the download (status ${response.status})`,
    )
  }
}

export interface TranscriptionProvider {
  id: string
  name: string
  type: string
  /** Used when no model is set, or null when the provider needs one named. */
  defaultModel: string | null
  isDefault: boolean
}

export async function fetchTranscriptionProviders(
  baseUrl: string,
): Promise<TranscriptionProvider[]> {
  const response = await fetch(`${baseUrl}/transcribe/providers`)
  if (!response.ok) {
    throw new Error(`Couldn’t list providers (status ${response.status})`)
  }
  const body = (await response.json()) as { providers: TranscriptionProvider[] }
  return body.providers
}

const SERVER_CODES: Record<string, VoiceErrorCode> = {
  no_provider: 'no-provider',
  unknown_provider: 'no-provider',
  model_required: 'model-required',
  provider_error: 'provider-error',
  unsupported_os: 'local-unavailable',
  helper_missing: 'local-unavailable',
  whisper_missing: 'local-unavailable',
  locale_unsupported: 'local-unavailable',
  permission_denied: 'local-unavailable',
  model_not_installed: 'model-downloading',
}

export async function transcribeRecording(input: {
  audio: Blob
  /** Where the clip goes; local engines need WAV (see wav.ts). */
  target?: RecordingTarget
  language?: string
  providerId?: string | null
  model?: string
  signal?: AbortSignal
}): Promise<string> {
  const form = new FormData()
  form.append('audio', input.audio, `speech.${extensionFor(input.audio.type)}`)
  if (input.target && input.target !== 'provider') {
    form.append('engine', input.target)
  }
  if (input.language) form.append('language', input.language)
  if (input.providerId) form.append('providerId', input.providerId)
  if (input.model?.trim()) form.append('model', input.model.trim())

  let response: Response
  let baseUrl: string | undefined
  try {
    baseUrl = await getAgentServerUrl()
    response = await fetch(`${baseUrl}/transcribe`, {
      method: 'POST',
      body: form,
      signal: input.signal,
    })
  } catch (error) {
    if (input.signal?.aborted) throw error
    throw new VoiceError(
      'server-unreachable',
      baseUrl && (await isServerRunning(baseUrl))
        ? 'The connection to Roo’s local server broke off before the recording was transcribed.'
        : 'Couldn’t reach Roo’s local server to transcribe. Check that Roo is running, then try again.',
    )
  }

  const body = (await response.json().catch(() => ({}))) as {
    text?: string
    code?: string
    error?: string
  }
  if (response.ok) return body.text ?? ''

  const code = SERVER_CODES[body.code ?? ''] ?? 'provider-error'
  throw new VoiceError(
    code,
    body.error ?? `Transcription failed (status ${response.status}).`,
    code === 'provider-error' ? undefined : 'open-voice-settings',
  )
}

/** Tells a server that is not there from one that dropped a request. */
async function isServerRunning(baseUrl: string): Promise<boolean> {
  try {
    const signal = AbortSignal.timeout(2000)
    return (await fetch(`${baseUrl}/health`, { signal })).ok
  } catch {
    return false
  }
}

function extensionFor(mediaType: string): string {
  if (mediaType.includes('wav')) return 'wav'
  if (mediaType.includes('ogg')) return 'ogg'
  if (mediaType.includes('mp4')) return 'm4a'
  return 'webm'
}
