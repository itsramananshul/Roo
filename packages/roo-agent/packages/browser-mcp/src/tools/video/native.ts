/**
 * On-device services the media tools (`video`, `audio`) use, installed by the
 * server at start-up the same way as the speech transcriber (video/audio.ts):
 *
 *   ScreenTextRecognizer  text in images (Apple Vision, the roo-ocr helper)
 *   TranscriptTranslator  Apple's on-device Translation (roo-transcribe)
 *   AudioConverter        any audio file -> 16-bit WAV, or AAC in M4A
 *                         (AVFoundation, roo-transcribe)
 *
 * This package cannot import the server, so each is a function the server
 * sets. Without one (unit tests, a bare MCP host, another OS) the feature
 * reports that it is unavailable instead of guessing. None of them sends
 * anything over the network.
 */

/** A recognized line of text; the box is in fractions of the image, origin top left. */
export interface ScreenTextLine {
  text: string
  /** 0..1, as reported by the engine. */
  confidence: number
  box: { x: number; y: number; width: number; height: number }
}

export interface ScreenTextImage {
  image: string
  width?: number
  height?: number
  lines: ScreenTextLine[]
  error?: string
}

export type ScreenTextRecognizer = (input: {
  /** Image files (JPEG, PNG, ...) to read, in order. */
  images: string[]
  /** BCP 47 languages to prefer; default: detected. */
  languages?: string[]
  signal?: AbortSignal
}) => Promise<{ engine: string; images: ScreenTextImage[] }>

export type TranscriptTranslator = (input: {
  texts: string[]
  /** BCP 47 target language. */
  to: string
  /** BCP 47 source language; detected when omitted. */
  from?: string
  signal?: AbortSignal
}) => Promise<{
  texts: string[]
  source: string
  target: string
  engine: string
  /** The texts were already in the target language. */
  unchanged?: boolean
}>

export interface ConvertedAudio {
  path: string
  /** Seconds written. */
  duration: number
  sampleRate: number
  channels: number
  bytes: number
  /** Length of the whole input, when known. */
  sourceDuration?: number
}

export type AudioConverter = (input: {
  input: string
  output: string
  format: 'wav' | 'm4a'
  from?: number
  to?: number
  /** WAV only: sample rate (default 16000) and channels (default 1). */
  sampleRate?: number
  channels?: number
  signal?: AbortSignal
}) => Promise<ConvertedAudio>

let recognizer: ScreenTextRecognizer | undefined
let translator: TranscriptTranslator | undefined
let converter: AudioConverter | undefined

/** Called by the server with its OCR engine; undefined uninstalls. */
export function setScreenTextRecognizer(
  value: ScreenTextRecognizer | undefined,
): void {
  recognizer = value
}

export function screenTextRecognizer(): ScreenTextRecognizer | undefined {
  return recognizer
}

/** Called by the server with its on-device translator; undefined uninstalls. */
export function setTranscriptTranslator(
  value: TranscriptTranslator | undefined,
): void {
  translator = value
}

export function transcriptTranslator(): TranscriptTranslator | undefined {
  return translator
}

/** Called by the server with its audio converter; undefined uninstalls. */
export function setAudioConverter(value: AudioConverter | undefined): void {
  converter = value
}

export function audioConverter(): AudioConverter | undefined {
  return converter
}
