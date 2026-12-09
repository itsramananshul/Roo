import { queryMicPermission } from '../micPermission'
import { VoiceError } from './types'

/** Opens the default microphone, translating failures into fixable errors. */
export async function openMicrophone(): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new VoiceError(
      'unsupported',
      'This browser can’t record from a microphone here.',
    )
  }
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
    })
  } catch (error) {
    throw await microphoneError(error)
  }
}

/**
 * Maps getUserMedia / SpeechRecognition failures to what the user can do.
 * A refusal in the side panel is usually just the prompt it cannot show, so
 * only an explicit `denied` state counts as blocked.
 */
export async function microphoneError(error: unknown): Promise<VoiceError> {
  const name =
    typeof error === 'string'
      ? error
      : error instanceof Error || error instanceof DOMException
        ? error.name
        : ''
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    return new VoiceError('mic-missing', 'No microphone was found.')
  }
  if (name === 'NotReadableError' || name === 'AbortError') {
    return new VoiceError(
      'mic-missing',
      'The microphone couldn’t be opened. Another app may be using it.',
    )
  }
  if (
    name === 'NotAllowedError' ||
    name === 'SecurityError' ||
    name === 'not-allowed' ||
    name === 'service-not-allowed'
  ) {
    if ((await queryMicPermission()) === 'denied') {
      return new VoiceError(
        'mic-blocked',
        'The microphone is blocked for Roo. Set Microphone to Allow in Roo’s site settings, then try again.',
        'open-site-settings',
      )
    }
    return new VoiceError(
      'mic-needs-permission',
      'Roo needs microphone access. The side panel can’t ask, so allow it once in a tab.',
      'open-permission-page',
    )
  }
  return new VoiceError(
    'unsupported',
    error instanceof Error ? error.message : 'The microphone couldn’t start.',
  )
}

export function stopStream(stream: MediaStream | undefined): void {
  for (const track of stream?.getTracks() ?? []) track.stop()
}
