/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import {
  type HelperLine,
  type HelperRunner,
  LocalHelperError,
  LocalTranscriptionService,
  parseWordTimings,
} from '../../../src/lib/transcription/local-transcription'

const HELPER = '/res/bin/roo-transcribe'

/** A fake roo-transcribe answering one line per command. */
function service(answer: HelperLine, exitCode = 0) {
  const calls: { args: string[]; file?: string; body?: string }[] = []
  const runner: HelperRunner = async (_binary, args) => {
    const file = args.at(-1) as string
    const call: { args: string[]; file?: string; body?: string } = { args }
    if (args[0] === 'translate') {
      call.file = file
      call.body = await readFile(file, 'utf8')
    }
    calls.push(call)
    return { exitCode, result: answer, stdout: JSON.stringify(answer) }
  }
  const local = new LocalTranscriptionService({
    platform: 'darwin',
    runHelper: runner,
    helperPath: HELPER,
    detectWhisper: () => ({
      available: false,
      binary: null,
      model: null,
      reason: 'not installed',
    }),
  })
  return { local, calls }
}

describe('word timings', () => {
  it('keeps well-formed words only', () => {
    expect(
      parseWordTimings([
        { text: 'hello', start: 0.5, end: 0.9, confidence: 0.8 },
        { text: 'there', start: 1 },
        { text: 'bad', start: 'x' },
        { start: 2, end: 3 },
        { text: 'backwards', start: 4, end: 3 },
        null,
      ]),
    ).toEqual([
      { text: 'hello', start: 0.5, end: 0.9, confidence: 0.8 },
      { text: 'there', start: 1, end: 1 },
      { text: 'backwards', start: 4, end: 4 },
    ])
    expect(parseWordTimings('nope')).toEqual([])
  })

  it('asks the Apple helper for words only when wanted', async () => {
    const { local, calls } = service({
      text: 'hello there',
      engine: 'speech-analyzer',
      locale: 'en-US',
      words: [{ text: 'hello', start: 0, end: 0.4 }],
    })
    const audio = new Uint8Array([82, 73, 70, 70])
    const timed = await local.transcribe({
      engine: 'apple',
      audio,
      mediaType: 'audio/wav',
      language: 'en-US',
      words: true,
    })
    expect(calls[0]?.args.slice(0, 4)).toEqual([
      'transcribe',
      '--locale',
      'en-US',
      '--words',
    ])
    expect(timed.words).toEqual([{ text: 'hello', start: 0, end: 0.4 }])
    const plain = await local.transcribe({
      engine: 'apple',
      audio,
      mediaType: 'audio/wav',
    })
    expect(calls[1]?.args).not.toContain('--words')
    expect(plain.words).toBeUndefined()
  })
})

describe('convertAudio', () => {
  it('passes the range and format and reads the result', async () => {
    const { local, calls } = service({
      path: '/tmp/out.wav',
      format: 'wav',
      duration: 30,
      sampleRate: 16000,
      channels: 1,
      bytes: 960044,
      sourceDuration: 3600.5,
    })
    const result = await local.convertAudio({
      input: '/Users/me/Downloads/episode.mp3',
      output: '/tmp/out.wav',
      format: 'wav',
      from: 60,
      to: 90,
      sampleRate: 16000,
      channels: 1,
    })
    expect(calls[0]?.args).toEqual([
      'convert',
      '--format',
      'wav',
      '--from',
      '60',
      '--to',
      '90',
      '--rate',
      '16000',
      '--channels',
      '1',
      '/Users/me/Downloads/episode.mp3',
      '/tmp/out.wav',
    ])
    expect(result).toEqual({
      path: '/tmp/out.wav',
      format: 'wav',
      duration: 30,
      sampleRate: 16000,
      channels: 1,
      bytes: 960044,
      sourceDuration: 3600.5,
    })
  })

  it('reports the helper’s error code', async () => {
    const { local } = service(
      { error: 'The file has no audio track.', code: 'no_audio' },
      1,
    )
    const failure = await local
      .convertAudio({ input: '/a.mov', output: '/b.m4a', format: 'm4a' })
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(LocalHelperError)
    expect(failure).toMatchObject({
      code: 'no_audio',
      message: 'The file has no audio track.',
    })
  })

  it('needs macOS', async () => {
    const local = new LocalTranscriptionService({
      platform: 'linux',
      helperPath: HELPER,
    })
    await expect(
      local.convertAudio({ input: '/a', output: '/b', format: 'wav' }),
    ).rejects.toThrow()
  })
})

describe('translate', () => {
  it('hands texts over in a private file and removes it', async () => {
    const { local, calls } = service({
      texts: ['Bonjour', 'Merci'],
      source: 'en',
      target: 'fr',
      engine: 'apple-translation',
    })
    const result = await local.translate({
      texts: ['Hello', 'Thanks'],
      to: 'fr',
      from: 'en',
    })
    expect(result).toEqual({
      texts: ['Bonjour', 'Merci'],
      source: 'en',
      target: 'fr',
      engine: 'apple-translation',
    })
    expect(calls[0]?.args.slice(0, 5)).toEqual([
      'translate',
      '--to',
      'fr',
      '--from',
      'en',
    ])
    expect(JSON.parse(calls[0]?.body ?? '')).toEqual({
      texts: ['Hello', 'Thanks'],
    })
    expect(existsSync(calls[0]?.file as string)).toBe(false)
  })

  it('says when the language pair is not installed', async () => {
    const { local, calls } = service(
      { error: 'en → xh is not installed.', code: 'not_installed' },
      1,
    )
    await expect(local.translate({ texts: ['Hi'], to: 'xh' })).rejects.toThrow(
      'not installed',
    )
    expect(existsSync(calls[0]?.file as string)).toBe(false)
  })

  it('refuses a malformed language without running the helper', async () => {
    const { local, calls } = service({})
    await expect(
      local.translate({ texts: ['Hi'], to: 'fr; rm -rf /' }),
    ).rejects.toMatchObject({ code: 'unsupported' })
    expect(calls).toHaveLength(0)
  })

  it('rejects an answer that lost lines', async () => {
    const { local } = service({ texts: ['Bonjour'], target: 'fr' })
    await expect(
      local.translate({ texts: ['Hello', 'Thanks'], to: 'fr' }),
    ).rejects.toThrow('Translation failed')
  })
})
