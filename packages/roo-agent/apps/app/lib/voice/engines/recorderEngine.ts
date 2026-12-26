import { transcribeRecording } from '../transcriptionClient'
import { isMacPlatform, type RecordingTarget } from '../voiceSettings'
import { recordingToWav } from '../wav'
import { openMicrophone, stopStream } from './microphone'
import {
  type VoiceEngine,
  VoiceError,
  type VoiceSession,
  type VoiceSessionHandlers,
} from './types'

/** Clips shorter than this carry no words; skip the provider call. */
const MIN_CLIP_MS = 300

const PREFERRED_TYPES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg']

/**
 * Records with MediaRecorder and transcribes the whole clip on release through
 * the local server: on this machine (`local`, `whisper`) or with the user's AI
 * provider. No interim text: the engine sees the audio only once complete.
 *
 * `target` may be a function so `auto` is decided when the clip is sent.
 */
export function createRecorderEngine(options: {
  target: RecordingTarget | (() => Promise<RecordingTarget>)
  language: string
  providerId: string | null
  model: string
}): VoiceEngine {
  return {
    interim: false,
    async start(handlers: VoiceSessionHandlers): Promise<VoiceSession> {
      handlers.onPhase('starting')
      const stream = await openMicrophone()
      const mimeType = PREFERRED_TYPES.find((type) =>
        MediaRecorder.isTypeSupported(type),
      )
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : {})
      const chunks: Blob[] = []
      recorder.addEventListener('dataavailable', (event) => {
        if (event.data.size > 0) chunks.push(event.data)
      })
      // Unplugging the mic or another app taking it ends the track.
      const [track] = stream.getAudioTracks()
      track?.addEventListener('ended', () => {
        if (recorder.state === 'inactive') return
        recorder.stop()
        handlers.onMicLost?.()
      })

      const stopped = new Promise<void>((resolve) => {
        recorder.addEventListener('stop', () => resolve(), { once: true })
      })
      const startedAt = performance.now()
      recorder.start()
      handlers.onPhase('listening')

      const abort = new AbortController()
      const finish = async () => {
        if (recorder.state !== 'inactive') recorder.stop()
        await stopped
        stopStream(stream)
      }

      return {
        async stop() {
          const duration = performance.now() - startedAt
          await finish()
          const audio = new Blob(chunks, {
            type: recorder.mimeType || mimeType || 'audio/webm',
          })
          if (duration < MIN_CLIP_MS || audio.size === 0) return ''
          handlers.onPhase('transcribing')
          const target =
            typeof options.target === 'function'
              ? await options.target()
              : options.target
          return transcribeRecording({
            audio: target === 'provider' ? audio : await toWav(audio),
            target,
            language: options.language,
            providerId: options.providerId,
            model: options.model,
            signal: abort.signal,
          })
        },
        cancel() {
          abort.abort()
          void finish()
        },
      }
    },
  }
}

/** On-device engines read WAV, not MediaRecorder's WebM. */
async function toWav(audio: Blob): Promise<Blob> {
  let converted: { wav: Blob; silent: boolean }
  try {
    converted = await recordingToWav(audio)
  } catch (error) {
    throw new VoiceError(
      'unsupported',
      `Couldn’t prepare the recording for on-device transcription: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (converted.silent) {
    throw new VoiceError(
      'mic-silent',
      isMacPlatform()
        ? 'The microphone recorded only silence, so there was nothing to transcribe. macOS may be blocking Roo’s microphone: open System Settings → Privacy & Security → Microphone, turn Roo’s browser off and on again, then restart Roo. Also check the input device in System Settings → Sound.'
        : 'The microphone recorded only silence, so there was nothing to transcribe. Windows may be blocking Roo’s microphone: open Settings → Privacy & security → Microphone, make sure microphone access and “Let desktop apps access your microphone” are on, then restart Roo. Also check the input device in Settings → System → Sound.',
    )
  }
  return converted.wav
}
