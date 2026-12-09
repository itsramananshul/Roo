/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, describe, expect, it } from 'bun:test'
import {
  setVideoSpeechTranscriber,
  videoSpeechTranscriber,
} from '@roo/browser-mcp/tools/video/audio'
import {
  type LocalEngine,
  LocalTranscriptionError,
  type LocalTranscriptionService,
} from '../../../src/lib/transcription/local-transcription'
import { installVideoSpeechTranscriber } from '../../../src/lib/transcription/video-speech'

function fakeService(
  answer: (engine: LocalEngine) => { text: string; engine: string },
) {
  const engines: LocalEngine[] = []
  const service = {
    transcribe: async (input: { engine: LocalEngine; mediaType: string }) => {
      expect(input.mediaType).toBe('audio/wav')
      engines.push(input.engine)
      return { ...answer(input.engine), locale: null }
    },
  } as unknown as LocalTranscriptionService
  return { service, engines }
}

const wav = new Uint8Array([1, 2, 3])

describe('installVideoSpeechTranscriber', () => {
  afterEach(() => setVideoSpeechTranscriber(undefined))

  it('uses the on-device Apple engine', async () => {
    const { service, engines } = fakeService(() => ({
      text: 'hello',
      engine: 'speech-analyzer',
    }))
    installVideoSpeechTranscriber(service)
    const result = await videoSpeechTranscriber()?.({
      audio: wav,
      mediaType: 'audio/wav',
    })
    expect(result?.text).toBe('hello')
    expect(engines).toEqual(['apple'])
  })

  it('falls back to whisper.cpp when the Apple helper is missing', async () => {
    const { service, engines } = fakeService((engine) => {
      if (engine === 'apple') {
        throw new LocalTranscriptionError('helper_missing', 'no helper')
      }
      return { text: 'from whisper', engine: 'whisper.cpp' }
    })
    installVideoSpeechTranscriber(service)
    const result = await videoSpeechTranscriber()?.({
      audio: wav,
      mediaType: 'audio/wav',
    })
    expect(result?.text).toBe('from whisper')
    expect(engines).toEqual(['apple', 'whisper'])
  })

  it('keeps the Apple error when there is no whisper.cpp either', async () => {
    const { service } = fakeService((engine) => {
      throw engine === 'apple'
        ? new LocalTranscriptionError('helper_missing', 'no helper')
        : new LocalTranscriptionError('whisper_missing', 'no whisper')
    })
    installVideoSpeechTranscriber(service)
    await expect(
      videoSpeechTranscriber()?.({ audio: wav, mediaType: 'audio/wav' }),
    ).rejects.toThrow('no helper')
  })

  it('does not hide a model download in progress behind whisper', async () => {
    const { service, engines } = fakeService(() => {
      throw new LocalTranscriptionError('model_not_installed', 'downloading')
    })
    installVideoSpeechTranscriber(service)
    await expect(
      videoSpeechTranscriber()?.({ audio: wav, mediaType: 'audio/wav' }),
    ).rejects.toThrow('downloading')
    expect(engines).toEqual(['apple'])
  })
})
