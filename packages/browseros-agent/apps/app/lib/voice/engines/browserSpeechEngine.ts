import { microphoneError } from './microphone'
import {
  type VoiceEngine,
  VoiceError,
  type VoiceSession,
  type VoiceSessionHandlers,
} from './types'

/**
 * Chrome's built-in SpeechRecognition, preferring the on-device model.
 *
 * Recent Chrome exposes `SpeechRecognition.available()` / `install()` and a
 * `processLocally` flag: the model is a one-time download, after which audio
 * never leaves the machine. Without it, recognition goes to Google's online
 * service, which needs API keys that Chromium forks usually lack (it fails
 * with `network`). Measured in Roo's Chromium 155: the on-device model
 * installs and runs but returns no words, and the online service fails, which
 * is why provider transcription is the default.
 */

interface RecognitionAlternative {
  transcript: string
}
interface RecognitionResult {
  isFinal: boolean
  0?: RecognitionAlternative
}
interface RecognitionEvent {
  resultIndex: number
  results: ArrayLike<RecognitionResult>
}
interface Recognition {
  continuous: boolean
  interimResults: boolean
  lang: string
  processLocally?: boolean
  start(): void
  stop(): void
  abort(): void
  onstart: (() => void) | null
  onresult: ((event: RecognitionEvent) => void) | null
  onerror: ((event: { error: string; message?: string }) => void) | null
  onend: (() => void) | null
}

export type OnDeviceAvailability =
  | 'available'
  | 'downloadable'
  | 'downloading'
  | 'unavailable'

interface RecognitionConstructor {
  new (): Recognition
  available?(options: {
    langs: string[]
    processLocally: boolean
  }): Promise<OnDeviceAvailability>
  install?(options: {
    langs: string[]
    processLocally: boolean
  }): Promise<boolean>
}

export function speechRecognitionConstructor():
  | RecognitionConstructor
  | undefined {
  if (typeof window === 'undefined') return undefined
  const scope = window as unknown as {
    SpeechRecognition?: RecognitionConstructor
    webkitSpeechRecognition?: RecognitionConstructor
  }
  return scope.SpeechRecognition ?? scope.webkitSpeechRecognition
}

export interface BrowserSpeechStatus {
  supported: boolean
  /** Null when this Chrome has no on-device API at all. */
  onDevice: OnDeviceAvailability | null
}

export async function browserSpeechStatus(
  language: string,
): Promise<BrowserSpeechStatus> {
  const Constructor = speechRecognitionConstructor()
  if (!Constructor) return { supported: false, onDevice: null }
  if (!Constructor.available) return { supported: true, onDevice: null }
  try {
    const onDevice = await Constructor.available({
      langs: [language],
      processLocally: true,
    })
    return { supported: true, onDevice }
  } catch {
    return { supported: true, onDevice: 'unavailable' }
  }
}

/** Downloads the on-device model; resolves false when Chrome refuses. */
export async function installOnDeviceModel(language: string): Promise<boolean> {
  const Constructor = speechRecognitionConstructor()
  if (!Constructor?.install) return false
  return Constructor.install({ langs: [language], processLocally: true })
}

function recognitionError(error: string, message?: string): VoiceError | null {
  switch (error) {
    case 'network':
      return new VoiceError(
        'speech-service',
        'The browser’s online speech service couldn’t be reached. This Chromium build likely has no access to it. Switch voice input to an AI provider in Settings → Voice input.',
        'open-voice-settings',
      )
    case 'language-not-supported':
      return new VoiceError(
        'speech-service',
        'The browser’s speech engine doesn’t support this language. Choose another under Settings → Voice input.',
        'open-voice-settings',
      )
    case 'audio-capture':
      return new VoiceError('mic-missing', 'No microphone was found.')
    case 'no-speech':
    case 'aborted':
      return null
    default:
      return new VoiceError(
        'speech-service',
        message || `Speech recognition failed (${error}).`,
      )
  }
}

export function createBrowserSpeechEngine(options: {
  language: string
}): VoiceEngine {
  return {
    interim: true,
    async start(handlers: VoiceSessionHandlers): Promise<VoiceSession> {
      const Constructor = speechRecognitionConstructor()
      if (!Constructor) {
        throw new VoiceError(
          'unsupported',
          'This browser has no built-in speech recognition. Switch voice input to an AI provider in Settings → Voice input.',
          'open-voice-settings',
        )
      }
      handlers.onPhase('starting')

      const status = await browserSpeechStatus(options.language)
      let processLocally = status.onDevice === 'available'
      if (
        status.onDevice === 'downloadable' ||
        status.onDevice === 'downloading'
      ) {
        handlers.onPhase('downloading-model')
        processLocally = await installOnDeviceModel(options.language).catch(
          () => false,
        )
      }

      const recognition = new Constructor()
      recognition.continuous = true
      recognition.interimResults = true
      recognition.lang = options.language
      if (processLocally && 'processLocally' in recognition) {
        recognition.processLocally = true
      }

      let finalText = ''
      let interimText = ''
      let cancelled = false
      let stopping = false
      let rawError: { error: string; message?: string } | null = null
      const failure = async (): Promise<VoiceError | null> => {
        if (!rawError) return null
        if (
          rawError.error === 'not-allowed' ||
          rawError.error === 'service-not-allowed'
        ) {
          return microphoneError(rawError.error)
        }
        return recognitionError(rawError.error, rawError.message)
      }
      let resolveEnded: () => void = () => undefined
      const ended = new Promise<void>((resolve) => {
        resolveEnded = resolve
      })

      recognition.onresult = (event) => {
        interimText = ''
        for (
          let index = event.resultIndex;
          index < event.results.length;
          index++
        ) {
          const result = event.results[index]
          const text = result?.[0]?.transcript ?? ''
          if (result?.isFinal) finalText += `${text} `
          else interimText += text
        }
        handlers.onInterim?.(`${finalText}${interimText}`.trim())
      }
      recognition.onerror = (event) => {
        rawError = { error: event.error, message: event.message }
      }
      recognition.onend = () => {
        resolveEnded()
        if (stopping || cancelled) return
        // Ended without being asked: surface the reason, if any.
        void failure().then((error) => handlers.onEnded?.(error ?? undefined))
      }

      // Either onstart fires, or the recogniser ends without starting.
      const started = await new Promise<boolean>((resolve) => {
        recognition.onstart = () => resolve(true)
        void ended.then(() => resolve(false))
        try {
          recognition.start()
        } catch {
          resolve(false)
        }
      })
      if (!started) {
        throw (
          (await failure()) ??
          new VoiceError('speech-service', 'Speech recognition didn’t start.')
        )
      }
      handlers.onPhase('listening')

      return {
        async stop() {
          stopping = true
          recognition.stop()
          await ended
          const error = await failure()
          if (error) throw error
          // A recogniser that never finalised still showed interim words.
          return `${finalText}${interimText}`.trim()
        },
        cancel() {
          cancelled = true
          recognition.abort()
        },
      }
    },
  }
}
