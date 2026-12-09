/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { setVideoSpeechTranscriber } from '@roo/browser-mcp/tools/video/audio'
import {
  type LocalEngine,
  LocalTranscriptionError,
  type LocalTranscriptionService,
} from './local-transcription'

/**
 * Gives the browser `video` tool the same on-device speech-to-text as voice
 * input: Apple's engine through the bundled roo-transcribe helper, else a
 * whisper.cpp the user installed. The tool hands over 16 kHz mono WAV
 * segments of a video's audio; nothing leaves the machine.
 *
 * The service is shared with the /transcribe routes, so a one-time model
 * download the tool starts shows its progress in Settings → Voice input.
 */
export function installVideoSpeechTranscriber(
  local: LocalTranscriptionService,
): void {
  const run = (
    engine: LocalEngine,
    audio: Uint8Array,
    language?: string,
    signal?: AbortSignal,
  ) =>
    local.transcribe({
      engine,
      audio,
      mediaType: 'audio/wav',
      language,
      signal,
    })
  setVideoSpeechTranscriber(async ({ audio, language, signal }) => {
    try {
      return await run('apple', audio, language, signal)
    } catch (error) {
      // Apple's engine is missing or has no model for this language: a
      // user-installed whisper.cpp may still do it.
      const fallback =
        error instanceof LocalTranscriptionError &&
        ['unsupported_os', 'helper_missing', 'locale_unsupported'].includes(
          error.code,
        )
      if (!fallback) throw error
      try {
        return await run('whisper', audio, language, signal)
      } catch (whisperError) {
        if (
          whisperError instanceof LocalTranscriptionError &&
          whisperError.code === 'whisper_missing'
        ) {
          throw error
        }
        throw whisperError
      }
    }
  })
}
