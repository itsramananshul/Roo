import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import {
  browserSpeechStatus,
  installOnDeviceModel,
} from '@/lib/voice/engines/browserSpeechEngine'
import {
  type MicPermissionState,
  watchMicPermission,
} from '@/lib/voice/micPermission'
import {
  fetchLocalTranscriptionStatus,
  fetchTranscriptionProviders,
  prepareLocalTranscription,
} from '@/lib/voice/transcriptionClient'
import {
  DEFAULT_VOICE_SETTINGS,
  readVoiceSettings,
  type VoiceSettings,
  voiceSettingsStorage,
  withVoiceDefaults,
} from '@/lib/voice/voiceSettings'
import { useAgentServerUrl } from '@/modules/browseros/agent-server-url.hooks'

const VOICE_QUERY_KEYS = {
  providers: (baseUrl: string) => ['voice-transcription-providers', baseUrl],
  browserSpeech: (language: string) => ['voice-browser-speech', language],
  local: (baseUrl: string, language: string) => [
    'voice-local-transcription',
    baseUrl,
    language,
  ],
}

/**
 * This Mac's on-device engine (and any whisper.cpp), from the local server.
 * Polls while a model downloads so progress moves.
 */
export function useLocalTranscriptionStatus(language: string) {
  const { baseUrl, error: urlError } = useAgentServerUrl()
  const query = useQuery({
    queryKey: VOICE_QUERY_KEYS.local(baseUrl as string, language),
    queryFn: () => fetchLocalTranscriptionStatus(baseUrl as string, language),
    enabled: Boolean(baseUrl),
    refetchInterval: (current) =>
      current.state.data?.apple.download.state === 'downloading' ? 1000 : false,
  })
  return { ...query, error: urlError ?? query.error }
}

/** Starts the one-time speech model download for a language. */
export function usePrepareLocalTranscription(language: string) {
  const { baseUrl } = useAgentServerUrl()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: () => prepareLocalTranscription(baseUrl as string, language),
    onSettled: () =>
      queryClient.invalidateQueries({
        queryKey: VOICE_QUERY_KEYS.local(baseUrl as string, language),
      }),
  })
}

/** The user's providers that can transcribe, from the local server. */
export function useTranscriptionProviders() {
  const { baseUrl, error: urlError } = useAgentServerUrl()
  const query = useQuery({
    queryKey: VOICE_QUERY_KEYS.providers(baseUrl as string),
    queryFn: () => fetchTranscriptionProviders(baseUrl as string),
    enabled: Boolean(baseUrl),
  })
  return { ...query, error: urlError ?? query.error }
}

/** What this browser's SpeechRecognition offers for the language. */
export function useBrowserSpeechStatus(language: string) {
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: VOICE_QUERY_KEYS.browserSpeech(language),
    queryFn: () => browserSpeechStatus(language),
  })
  const [installing, setInstalling] = useState(false)
  const [installFailed, setInstallFailed] = useState(false)
  const install = async () => {
    setInstalling(true)
    setInstallFailed(false)
    const ok = await installOnDeviceModel(language).catch(() => false)
    setInstalling(false)
    setInstallFailed(!ok)
    await queryClient.invalidateQueries({
      queryKey: VOICE_QUERY_KEYS.browserSpeech(language),
    })
  }
  return { ...query, install, installing, installFailed }
}

/** Voice settings from extension storage, kept live across pages. */
export function useVoiceSettings() {
  const [settings, setSettings] = useState<VoiceSettings>(
    DEFAULT_VOICE_SETTINGS,
  )
  const [loaded, setLoaded] = useState(false)
  useEffect(() => {
    void readVoiceSettings().then((value) => {
      setSettings(value)
      setLoaded(true)
    })
    return voiceSettingsStorage.watch((next) =>
      setSettings(withVoiceDefaults(next)),
    )
  }, [])
  const update = (patch: Partial<VoiceSettings>) => {
    const next = { ...settings, ...patch }
    setSettings(next)
    void voiceSettingsStorage.setValue(next)
  }
  return { settings, loaded, update }
}

export function useMicPermission(): MicPermissionState {
  const [state, setState] = useState<MicPermissionState>('unknown')
  useEffect(() => watchMicPermission(setState), [])
  return state
}
