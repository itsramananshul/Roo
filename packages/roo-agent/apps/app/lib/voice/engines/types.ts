import type { RecordingTarget } from '../voiceSettings'

/**
 * The contract between the push-to-talk hook and a speech engine. An engine
 * starts a session; the session is stopped (keep the words) or cancelled
 * (drop them). Engines report what they are doing so the composer can show it.
 */

export type VoicePhase =
  /** Opening the microphone. */
  | 'starting'
  /** One-time download of the browser's on-device speech model. */
  | 'downloading-model'
  | 'listening'
  /** Audio captured; waiting for the transcript. */
  | 'transcribing'

export interface VoiceSessionHandlers {
  onPhase(phase: VoicePhase): void
  /** Live text while speaking, for engines that stream it. */
  onInterim?(text: string): void
  /**
   * The engine ended on its own (an error, or the recogniser gave up). The
   * hook then returns to idle; `error` says why when it was not normal.
   */
  onEnded?(error?: VoiceError): void
  /**
   * The microphone went away mid-recording (unplugged, or taken by another
   * app). Nothing more is heard, but what was said until then is kept: the
   * hook stops the session as if the user had.
   */
  onMicLost?(): void
}

export interface VoiceSession {
  /** Stop listening and resolve with the transcript ('' when nothing). */
  stop(): Promise<string>
  /**
   * Transcribes the stopped recording again after that failed, sending only
   * what has no text yet. Engines that keep no recording don't have it.
   */
  retry?(): Promise<string>
  /**
   * Sends no further part of the recording than the one on its way. If there
   * is more, the transcription fails and can be tried again.
   */
  pause?(): void
  /** Stop listening and discard everything. */
  cancel(): void
}

export interface VoiceEngine {
  /** Whether this engine streams interim text while the user speaks. */
  readonly interim: boolean
  start(handlers: VoiceSessionHandlers): Promise<VoiceSession>
}

/** How a recording is turned into text. */
export interface RecorderOptions {
  target: RecordingTarget
  language: string
  providerId: string | null
  model: string
}

export type VoiceErrorCode =
  /** The side panel cannot prompt; the permission page can. */
  | 'mic-needs-permission'
  /** The user (or policy) blocked the microphone for Roo. */
  | 'mic-blocked'
  /** Chrome allows the mic but the OS (macOS/Windows privacy) blocks Roo. */
  | 'mic-blocked-by-system'
  | 'mic-missing'
  /** The mic opened but delivered pure silence (macOS access missing). */
  | 'mic-silent'
  | 'no-provider'
  | 'model-required'
  | 'provider-error'
  | 'server-unreachable'
  /** This Mac's (or whisper.cpp's) engine can't run; settings say why. */
  | 'local-unavailable'
  /** The on-device model is downloading; try again shortly. */
  | 'model-downloading'
  | 'speech-service'
  | 'no-transcript'
  /** The chat was left before all of a recording was sent. */
  | 'interrupted'
  | 'unsupported'

/** What the UI can offer as the one-click fix. */
export type VoiceErrorAction =
  | 'open-permission-page'
  | 'open-site-settings'
  | 'open-voice-settings'

export class VoiceError extends Error {
  constructor(
    readonly code: VoiceErrorCode,
    message: string,
    readonly action?: VoiceErrorAction,
  ) {
    super(message)
    this.name = 'VoiceError'
  }
}

export function leftChatError(): VoiceError {
  return new VoiceError(
    'interrupted',
    'You left the chat before all of your recording was written down.',
  )
}
