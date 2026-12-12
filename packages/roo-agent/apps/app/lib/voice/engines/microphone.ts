import { isMacPlatform } from '@/lib/platform'
import { type MicPermissionState, queryMicPermission } from '../micPermission'
import { VoiceError } from './types'

/** Opens the default microphone, translating failures into fixable errors. */
export async function openMicrophone(): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new VoiceError(
      'unsupported',
      'This browser can’t record from a microphone here.',
    )
  }
  let stream: MediaStream
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
    })
  } catch (error) {
    throw await microphoneError(error)
  }
  // Chrome granted the mic but the OS did not: the track arrives already
  // ended. Recording it would only capture nothing.
  if (stream.getAudioTracks().some((track) => track.readyState === 'ended')) {
    stopStream(stream)
    throw systemBlockedError(isMacPlatform())
  }
  return stream
}

/**
 * The OS, not Chrome, is refusing the mic: macOS Privacy → Microphone (or
 * Windows' microphone privacy switch) is off for Roo. Chrome's site
 * permission is already granted, so the permission page cannot help.
 */
export function systemBlockedError(mac: boolean): VoiceError {
  return new VoiceError(
    'mic-blocked-by-system',
    mac
      ? 'macOS is blocking Roo’s microphone. Open System Settings → Privacy & Security → Microphone, turn Roo on, then restart Roo.'
      : 'Windows is blocking Roo’s microphone. Open Settings → Privacy & security → Microphone, turn on microphone access and “Let desktop apps access your microphone”, then restart Roo.',
  )
}

type MicrophoneErrorDeps = {
  permission?: () => Promise<MicPermissionState>
  isMac?: () => boolean
}

/**
 * Maps getUserMedia / SpeechRecognition failures to what the user can do.
 * A refusal in the side panel is usually just the prompt it cannot show, so
 * only an explicit `denied` state counts as blocked.
 */
export async function microphoneError(
  error: unknown,
  {
    permission = queryMicPermission,
    isMac = isMacPlatform,
  }: MicrophoneErrorDeps = {},
): Promise<VoiceError> {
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
    const state = await permission()
    if (state === 'denied') {
      return new VoiceError(
        'mic-blocked',
        'The microphone is blocked for Roo. Set Microphone to Allow in Roo’s site settings, then try again.',
        'open-site-settings',
      )
    }
    // Chrome already allows the mic, so the refusal came from the OS
    // (Chrome reports it as "Permission denied by system").
    const message = error instanceof Error ? error.message : ''
    const osCanRefuse = name === 'NotAllowedError' || name === 'not-allowed'
    if (osCanRefuse && (state === 'granted' || /by system/i.test(message))) {
      return systemBlockedError(isMac())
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
