import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { setDocumentReadScope } from '../documents/read-policy'
import { audio, audioExtension, parseWav } from './audio'
import { executeTool as executeToolRaw, type ToolResult } from './framework'
import {
  createBrowserOutputFileAccess,
  withBrowserOutputFileAccess,
} from './output-file'
import { encodeWav, setVideoSpeechTranscriber } from './video/audio'
import { type AudioConverter, setAudioConverter } from './video/native'

const access = createBrowserOutputFileAccess()
const executeTool: typeof executeToolRaw = (...args) =>
  withBrowserOutputFileAccess(access, () => executeToolRaw(...args))

let dir: string
const previous = process.env.ROO_DIR

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'audio-tool-'))
  setDocumentReadScope(access, { readOnly: false, workspaceDir: dir })
  process.env.ROO_DIR = join(dir, 'state')
})
afterAll(() => {
  if (previous === undefined) delete process.env.ROO_DIR
  else process.env.ROO_DIR = previous
  rmSync(dir, { recursive: true, force: true })
})
afterEach(() => {
  setVideoSpeechTranscriber(undefined)
  setAudioConverter(undefined)
})

function textOf(result: ToolResult): string {
  return result.content
    .map((item) => ('text' in item ? item.text : ''))
    .join('\n')
}

/** `seconds` of a loud tone at 16 kHz (speech-like enough to be recognized). */
function tone(seconds: number): Int16Array {
  return Int16Array.from(
    { length: seconds * 16_000 },
    (_, i) => Math.sin(i / 8) * 8000,
  )
}

/** A converter that "decodes" any file to `seconds` of tone from `from`. */
function fakeConverter(seconds: number, outputs: string[]): AudioConverter {
  return async ({ output, from = 0, to }) => {
    outputs.push(output)
    const length = Math.min(seconds, to ?? seconds) - from
    await writeFile(output, encodeWav(tone(length), 16_000))
    return {
      path: output,
      duration: length,
      sampleRate: 16_000,
      channels: 1,
      bytes: 44 + length * 32_000,
      sourceDuration: seconds,
    }
  }
}

describe('parseWav', () => {
  it('reads what encodeWav writes, past extra chunks', () => {
    const pcm = Int16Array.from([1, -2, 300, -32768, 32767])
    const wav = encodeWav(pcm, 16_000)
    expect([...parseWav(wav).pcm]).toEqual([...pcm])
    // A LIST chunk before the data, as AVFoundation and others write.
    const list = new Uint8Array([
      ...new TextEncoder().encode('LIST'),
      3,
      0,
      0,
      0,
      1,
      2,
      3,
      0, // pad byte for the odd size
    ])
    const withList = new Uint8Array(wav.length + list.length)
    withList.set(wav.subarray(0, 36))
    withList.set(list, 36)
    withList.set(wav.subarray(36), 36 + list.length)
    const parsed = parseWav(withList)
    expect(parsed).toMatchObject({ sampleRate: 16_000, channels: 1 })
    expect([...parsed.pcm]).toEqual([...pcm])
    expect(() => parseWav(new TextEncoder().encode('ID3 not a wav'))).toThrow(
      'not a WAV file',
    )
  })
})

describe('audioExtension', () => {
  it('keeps the URL’s extension, else maps the content type', () => {
    expect(audioExtension('https://x.test/ep/42.MP3?t=1', '')).toBe('.mp3')
    expect(audioExtension('https://x.test/feed/42', 'audio/mpeg')).toBe('.mp3')
    expect(
      audioExtension('https://x.test/feed/42', 'audio/x-m4a; charset=x'),
    ).toBe('.m4a')
    expect(audioExtension('https://x.test/feed/42', 'application/x')).toBe('')
  })
})

describe('audio tool', () => {
  it('needs exactly one of url and path', async () => {
    const none = await executeTool(audio, {}, { session: {} as BrowserSession })
    expect(none.isError).toBe(true)
    expect(textOf(none)).toContain('one of `url`, `path` or `memo`')
  })

  it('transcribes a local file with word timings and removes its copy', async () => {
    const memo = join(dir, 'memo.m4a')
    writeFileSync(memo, 'not really audio')
    const outputs: string[] = []
    setAudioConverter(fakeConverter(50, outputs))
    const calls: { bytes: number; words?: boolean }[] = []
    setVideoSpeechTranscriber(async ({ audio: wav, words }) => {
      calls.push({ bytes: wav.length, words })
      return {
        text: 'hello world',
        engine: 'test',
        words: [
          { text: 'hello', start: 1, end: 1.5, confidence: 0.9 },
          { text: 'world', start: 1.6, end: 2 },
        ],
      }
    })
    const result = await executeTool(
      audio,
      { path: memo, words: true, from: 10 },
      { session: {} as BrowserSession },
    )
    const text = textOf(result)
    expect(result.isError).toBeFalsy()
    expect(text).toContain('Transcript of')
    expect(text).toContain('memo.m4a (00:50)')
    expect(text).toContain('decoded on this Mac')
    // 40 s from 10 s: two ~20-30 s segments, each timed from 10 s on.
    expect(calls.length).toBeGreaterThanOrEqual(2)
    expect(calls.every((call) => call.words === true)).toBe(true)
    expect(text).toContain('[00:11] hello world')
    const structured = result.structuredContent as {
      segments: { start: number; words?: { start: number }[] }[]
    }
    expect(structured.segments[0]?.words?.[0]?.start).toBeCloseTo(11)
    expect(outputs).toHaveLength(1)
    expect(existsSync(outputs[0] as string)).toBe(false)
  })

  it('does not offer to continue past the end of a file', async () => {
    const memo = join(dir, 'long.m4a')
    writeFileSync(memo, 'not really audio')
    setAudioConverter(fakeConverter(300.5, []))
    setVideoSpeechTranscriber(async () => ({ text: 'hello' }))
    const result = await executeTool(
      audio,
      { path: memo, to: 600 },
      { session: {} as BrowserSession },
    )
    expect(result.isError).toBeFalsy()
    expect(textOf(result)).not.toContain('Continue with')
    expect(result.structuredContent).not.toHaveProperty('next')
  })

  it('refuses files outside the readable places', async () => {
    setAudioConverter(fakeConverter(5, []))
    setVideoSpeechTranscriber(async () => ({ text: 'x' }))
    const result = await executeTool(
      audio,
      { path: '/etc/hosts' },
      { session: {} as BrowserSession },
    )
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('outside the readable locations')
  })

  it('downloads and decodes locally when the browser cannot', async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        new Response('fake mp3 bytes', {
          headers: { 'content-type': 'audio/mpeg' },
        }),
    })
    try {
      const outputs: string[] = []
      const inputs: string[] = []
      const convert = fakeConverter(20, outputs)
      setAudioConverter(async (input) => {
        inputs.push(input.input)
        return convert(input)
      })
      setVideoSpeechTranscriber(async () => ({ text: 'episode one' }))
      const session = {
        pages: {
          newPage: async () => {
            throw new Error('no browser here')
          },
        },
      } as unknown as BrowserSession
      const url = `http://127.0.0.1:${server.port}/episode`
      const result = await executeTool(audio, { url }, { session })
      const text = textOf(result)
      expect(result.isError).toBeFalsy()
      expect(text).toContain(
        'The browser could not decode it (no browser here)',
      )
      expect(text).toContain('downloaded and decoded on this Mac')
      expect(text).toContain('[00:00] episode one')
      expect(inputs[0]?.endsWith('download.mp3')).toBe(true)
      expect(existsSync(inputs[0] as string)).toBe(false)
    } finally {
      server.stop(true)
    }
  })

  it('says when a URL is a web page, not audio', async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        new Response('<html></html>', {
          headers: { 'content-type': 'text/html' },
        }),
    })
    try {
      setAudioConverter(fakeConverter(5, []))
      setVideoSpeechTranscriber(async () => ({ text: 'x' }))
      const session = {
        pages: {
          newPage: async () => {
            throw new Error('no browser here')
          },
        },
      } as unknown as BrowserSession
      const result = await executeTool(
        audio,
        { url: `http://127.0.0.1:${server.port}/watch` },
        { session },
      )
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('a web page, not an audio file')
    } finally {
      server.stop(true)
    }
  })
})
