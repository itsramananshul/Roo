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
  audioConverter,
  setAudioConverter,
  setTranscriptTranslator,
  transcriptTranslator,
} from '@roo/browser-mcp/tools/video/native'
import { recognizeCaptured } from '@roo/browser-mcp/tools/video/transcript'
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
  afterEach(() => {
    setVideoSpeechTranscriber(undefined)
    setTranscriptTranslator(undefined)
    setAudioConverter(undefined)
  })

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

  it('skips a segment the recognizer reports as having no speech', async () => {
    let calls = 0
    const service = {
      transcribe: async () => {
        calls++
        if (calls === 1) {
          throw new LocalTranscriptionError(
            'transcription_failed',
            'On-device recognition failed: No speech detected',
          )
        }
        return { text: 'after the noise', engine: 'sf-speech', locale: null }
      },
    } as unknown as LocalTranscriptionService
    installVideoSpeechTranscriber(service)
    const pcm = new Int16Array(60 * 16_000).fill(1500)
    const result = await recognizeCaptured({
      ctx: { signal: undefined } as never,
      captured: {
        pcm,
        timeline: (sample) => sample / 16_000,
        speed: 1,
      },
      budget: { remainingMs: () => undefined, expired: () => false },
    })
    expect(calls).toBeGreaterThanOrEqual(2)
    expect(result.lines.map((line) => line.text)).toEqual(['after the noise'])
  })

  it('passes word requests through and installs translation and conversion', async () => {
    const seen: unknown[] = []
    const service = {
      transcribe: async (input: { words?: boolean }) => {
        seen.push(['transcribe', input.words])
        return {
          text: 'hi',
          engine: 'speech-analyzer',
          locale: null,
          words: [{ text: 'hi', start: 0, end: 0.2 }],
        }
      },
      translate: async (input: { texts: string[]; to: string }) => {
        seen.push(['translate', input.to])
        return { texts: ['salut'], source: 'en', target: 'fr', engine: 'x' }
      },
      convertAudio: async (input: { format: string }) => {
        seen.push(['convert', input.format])
        return { path: '/o.m4a', format: 'm4a', duration: 1 }
      },
    } as unknown as LocalTranscriptionService
    installVideoSpeechTranscriber(service)
    const result = await videoSpeechTranscriber()?.({
      audio: wav,
      mediaType: 'audio/wav',
      words: true,
    })
    expect(result?.words).toEqual([{ text: 'hi', start: 0, end: 0.2 }])
    await transcriptTranslator()?.({ texts: ['hi'], to: 'fr' })
    await audioConverter()?.({
      input: '/i.wav',
      output: '/o.m4a',
      format: 'm4a',
    })
    expect(seen).toEqual([
      ['transcribe', true],
      ['translate', 'fr'],
      ['convert', 'm4a'],
    ])
  })
})
