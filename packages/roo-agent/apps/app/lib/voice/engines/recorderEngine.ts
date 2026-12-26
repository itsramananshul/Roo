import { isMacPlatform } from '@/lib/platform'
import { cutAtQuietSpot } from '../quietSpot'
import { transcribeRecording } from '../transcriptionClient'
import { recordingToWav } from '../wav'
import { openMicrophone, stopStream } from './microphone'
import {
  leftChatError,
  type RecorderOptions,
  type VoiceEngine,
  VoiceError,
  type VoiceSession,
  type VoiceSessionHandlers,
} from './types'

/** Clips shorter than this carry no words; skip the provider call. */
const MIN_CLIP_MS = 300

/**
 * A recording longer than this goes on in a new piece at the next quiet spot,
 * so that converting it never needs the memory for all of it at once and no
 * request gets too large. The search starts a little earlier, because it has
 * to know how loud the room is.
 */
const PIECE_MS = 10 * 60_000
const QUIET_SEARCH_LEAD_MS = 30_000

const PREFERRED_TYPES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg']

/** A complete audio file with one part of what was said. */
interface Piece {
  recorder: MediaRecorder
  /** The sound. The recorder holds on to this array, so it is emptied. */
  readonly chunks: Blob[]
  startedAt: number
  stopped: Promise<void>
  /** Set once transcribed; `chunks` is emptied then. */
  text?: string
  silent?: boolean
}

/**
 * Records with MediaRecorder and transcribes on release through the local
 * server: on this machine (`local`, `whisper`) or with the user's AI provider.
 * No interim text: the engine sees the audio only once complete.
 *
 * The recording lives as long as its session, in memory only, so a failed
 * transcription can be tried again. `currentOptions` is asked before each part
 * is sent, so it never goes to a provider the user has switched away from.
 */
export function createRecorderEngine(
  currentOptions: () => Promise<RecorderOptions>,
): VoiceEngine {
  return {
    interim: false,
    async start(handlers: VoiceSessionHandlers): Promise<VoiceSession> {
      handlers.onPhase('starting')
      const stream = await openMicrophone()
      const mimeType = PREFERRED_TYPES.find((type) =>
        MediaRecorder.isTypeSupported(type),
      )
      const startPiece = (): Piece => {
        const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : {})
        const chunks: Blob[] = []
        recorder.addEventListener('dataavailable', (event) => {
          if (event.data.size > 0) chunks.push(event.data)
        })
        const stopped = new Promise<void>((resolve) => {
          recorder.addEventListener('stop', () => resolve(), { once: true })
        })
        recorder.start()
        return { recorder, chunks, startedAt: performance.now(), stopped }
      }
      let current = startPiece()
      let pieces = [current]
      const stopRecorders = () => {
        for (const { recorder } of pieces) {
          if (recorder.state !== 'inactive') recorder.stop()
        }
      }
      // Unplugging the mic or another app taking it ends the track.
      const [track] = stream.getAudioTracks()
      track?.addEventListener('ended', () => {
        if (current.recorder.state === 'inactive') return
        stopRecorders()
        handlers.onMicLost?.()
      })

      handlers.onPhase('listening')

      const cutting = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      const cutWhenLong = () => {
        timer = setTimeout(async () => {
          if (!track) return
          const previous = current
          await cutAtQuietSpot(track, cutting.signal, () => {
            current = startPiece()
            pieces.push(current)
          })
          if (previous === current || cutting.signal.aborted) return
          if (previous.recorder.state !== 'inactive') previous.recorder.stop()
          cutWhenLong()
        }, PIECE_MS - QUIET_SEARCH_LEAD_MS)
      }
      cutWhenLong()

      const abort = new AbortController()
      const finish = async () => {
        clearTimeout(timer)
        cutting.abort()
        stopRecorders()
        await Promise.all(pieces.map((piece) => piece.stopped))
        stopStream(stream)
      }

      let paused = false
      const transcribe = async (): Promise<string> => {
        handlers.onPhase('transcribing')
        let sending = false
        for (const piece of pieces) {
          if (piece.text !== undefined) continue
          if (paused && sending) throw leftChatError()
          sending = true
          const { target, ...using } = await currentOptions()
          abort.signal.throwIfAborted()
          const recorded = new Blob(piece.chunks, {
            type: piece.recorder.mimeType || mimeType || 'audio/webm',
          })
          const audio = target === 'provider' ? recorded : await toWav(recorded)
          piece.silent = audio === null
          piece.text = audio
            ? await transcribeRecording({
                audio,
                target,
                ...using,
                signal: abort.signal,
              })
            : ''
          piece.chunks.length = 0
        }
        // A pause as long as a whole piece is fine; hearing nothing is not.
        if (pieces.every((piece) => piece.silent)) throw silentError()
        return pieces
          .map((piece) => piece.text)
          .filter(Boolean)
          .join(' ')
      }

      return {
        async stop() {
          const stoppedAt = performance.now()
          await finish()
          // Stopped just after a cut, the last piece may have no sound yet.
          pieces = pieces.filter(
            ({ chunks, startedAt }) =>
              chunks.length > 0 && stoppedAt - startedAt >= MIN_CLIP_MS,
          )
          return pieces.length > 0 ? transcribe() : ''
        },
        retry() {
          paused = false
          return transcribe()
        },
        pause() {
          paused = true
        },
        cancel() {
          abort.abort()
          void finish().then(() => {
            for (const { chunks } of pieces) chunks.length = 0
          })
        },
      }
    },
  }
}

/** On-device engines read WAV, not MediaRecorder's WebM. Null when silent. */
async function toWav(audio: Blob): Promise<Blob | null> {
  try {
    const { wav, silent } = await recordingToWav(audio)
    return silent ? null : wav
  } catch (error) {
    throw new VoiceError(
      'unsupported',
      `Couldn’t prepare the recording for on-device transcription: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

function silentError(): VoiceError {
  return new VoiceError(
    'mic-silent',
    isMacPlatform()
      ? 'The microphone recorded only silence, so there was nothing to transcribe. macOS may be blocking Roo’s microphone: open System Settings → Privacy & Security → Microphone, turn Roo’s browser off and on again, then restart Roo. Also check the input device in System Settings → Sound.'
      : 'The microphone recorded only silence, so there was nothing to transcribe. Windows may be blocking Roo’s microphone: open Settings → Privacy & security → Microphone, make sure microphone access and “Let desktop apps access your microphone” are on, then restart Roo. Also check the input device in Settings → System → Sound.',
  )
}
