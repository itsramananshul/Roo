import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { getToolOutputDir } from '../tool-output-dir'
import { audio } from './audio'
import { startCallBudget } from './call-budget'
import { executeTool } from './framework'
import {
  createBrowserOutputFileAccess,
  withBrowserOutputFileAccess,
} from './output-file'
import { giveTabs, ownFile, setOwnServerPort } from './own-file'
import { setVideoSpeechTranscriber } from './video/audio'
import type { MediaItem } from './video/media'
import { setAudioConverter } from './video/native'
import {
  captureMediaAudio,
  SPEECH_PCM,
  TRANSCRIPT_LIMITS,
} from './video/transcript'

let dir = ''
let outputDir = ''
const previous = process.env.ROO_DIR

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'own-file-test-'))
  process.env.ROO_DIR = dir
  outputDir = await getToolOutputDir()
  setOwnServerPort(9105)
})
afterAll(() => {
  setOwnServerPort(undefined)
  if (previous === undefined) delete process.env.ROO_DIR
  else process.env.ROO_DIR = previous
  rmSync(dir, { recursive: true, force: true })
})

const raw = (path: string, base = 'http://127.0.0.1:9105/files/raw') =>
  `${base}?path=${encodeURIComponent(path)}`

describe('ownFile', () => {
  it('finds a file in the tool output folder and nothing else', async () => {
    const made = join(outputDir, 'report 1.pdf')
    writeFileSync(made, 'made')
    const outside = join(dir, 'secret.txt')
    writeFileSync(outside, 'secret')
    const link = join(outputDir, 'link.txt')
    symlinkSync(outside, link)

    expect(await ownFile(raw(made))).toEqual({ path: made, size: 4 })
    for (const url of [
      raw(outside),
      raw(link),
      raw(join(outputDir, '..', 'secret.txt')),
      raw(outputDir),
      raw(join(outputDir, 'gone.pdf')),
      raw('report 1.pdf'),
      raw(made, 'https://example.test/files/raw'),
      raw(made, 'http://127.0.0.1:9105/other'),
      raw(made, 'http://127.0.0.1:9106/files/raw'),
      raw(made, 'http://127.0.0.1/files/raw'),
      raw(made, 'https://127.0.0.1:9105/files/raw'),
      'http://127.0.0.1:9105/files/raw',
      'not a url',
    ]) {
      expect(`${url} ${await ownFile(url)}`).toBe(`${url} undefined`)
    }

    // Without a Roo server no address is Roo's own.
    setOwnServerPort(undefined)
    expect(await ownFile(raw(made))).toBeUndefined()
    setOwnServerPort(9105)
  })

  it('gives a conversation its own files and those in tabs of the user', async () => {
    const [mine, others] = ['mine.pdf', 'others.pdf'].map((name) => {
      writeFileSync(join(outputDir, name), name)
      return join(outputDir, name)
    })
    const access = createBrowserOutputFileAccess()
    access.record(mine)
    const read = (path: string) =>
      withBrowserOutputFileAccess(access, () => ownFile(raw(path)))

    expect(await read(mine)).toMatchObject({ path: mine })
    await expect(read(others)).rejects.toThrow(
      'not produced in this conversation',
    )

    giveTabs(access, ['https://example.test/', raw(others)])
    expect(await read(others)).toMatchObject({ path: others })
  })

  it('never looks up a file on another computer on Windows', async () => {
    const made = join(outputDir, 'clip.mp4')
    writeFileSync(made, 'made')
    // macOS and Linux find the file at `//…` too, so only the check for a
    // share can refuse it.
    const share = `/${made}`

    expect(await ownFile(raw(share), 'darwin')).toBeDefined()
    expect(await ownFile(raw(share), 'win32')).toBeUndefined()
    expect(await ownFile(raw(made), 'win32')).toBeDefined()
  })
})

/**
 * A browser on a web page (page 1) with room for one tab of Roo's own (page
 * 7). Each page runs what the tools send it, and its own fetch() is refused.
 */
function browser() {
  const log: string[] = []
  const sent = new Map<number, string[]>([
    [1, []],
    [7, []],
  ])
  let decoded: Uint8Array | undefined
  class OfflineAudioContext {
    async decodeAudioData(buffer: ArrayBuffer) {
      decoded = new Uint8Array(buffer)
      return {
        length: 4,
        duration: 1,
        sampleRate: 4,
        numberOfChannels: 1,
        getChannelData: () => new Float32Array([0, 0.5, -0.5, 1]),
      }
    }
  }
  const pageSession = (pageId: number) => {
    const page: Record<PropertyKey, unknown> = {}
    return {
      Runtime: {
        evaluate: async ({ expression }: { expression: string }) => {
          sent.get(pageId)?.push(expression)
          const value = await new Function(
            'window',
            'document',
            'OfflineAudioContext',
            'fetch',
            `return ${expression}`,
          )(
            page,
            { readyState: 'complete' },
            OfflineAudioContext,
            async () => new Response(null, { status: 403 }),
          )
          return { result: { value } }
        },
      },
      Page: {
        setDownloadBehavior: async () => ({}),
        addScriptToEvaluateOnNewDocument: async () => ({ identifier: '1' }),
        navigate: async ({ url }: { url: string }) => {
          log.push(`navigate ${pageId} ${url}`)
          return { frameId: 'f' }
        },
        setWebLifecycleState: async () => ({}),
      },
      Emulation: { setFocusEmulationEnabled: async () => ({}) },
    } as unknown as ProtocolApi
  }
  const own = pageSession(7)
  const session = {
    pages: {
      list: async () => [],
      getInfo: () => undefined,
      newPage: async (url: string) => {
        log.push(`new ${url}`)
        return 7
      },
      getSession: async () => ({ session: own, sessionId: 's7' }),
      close: async (pageId: number) => {
        log.push(`close ${pageId}`)
      },
    },
    runFirstInCrossOriginFrames: async () => {},
  } as unknown as BrowserSession
  return { session, webPage: pageSession(1), log, sent, decoded: () => decoded }
}

const ONLY_A_BLANK_TAB = [
  'new about:blank',
  'navigate 7 about:blank',
  'close 7',
]

describe('decoding the audio of one of Roo’s own files', () => {
  it('sends nothing of it to the web page that names it', async () => {
    const bytes = new Uint8Array(TRANSCRIPT_LIMITS.PUSH_BYTES + 1000)
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251
    const path = join(outputDir, 'talk.wav')
    writeFileSync(path, bytes)
    const { session, webPage, log, sent, decoded } = browser()
    const ctx = { session }

    const audio = await captureMediaAudio({
      ctx,
      session: webPage,
      item: { src: raw(path), source: 'url', duration: 1 } as MediaItem,
      drive: async () => {
        throw new Error('the page was asked to play it')
      },
      from: 0,
      to: null,
      speed: 1,
      budget: startCallBudget({}),
      notes: [],
      format: SPEECH_PCM,
    })

    expect(sent.get(1)).toEqual([])
    expect(log).toEqual(ONLY_A_BLANK_TAB)
    expect(Buffer.from(decoded() ?? []).equals(Buffer.from(bytes))).toBe(true)
    expect(audio.pcm.length).toBe(4)
  })

  it('does not open its address for the audio tool either', async () => {
    const path = join(outputDir, 'memo.wav')
    writeFileSync(path, 'memo')
    const { session, log, decoded } = browser()
    setVideoSpeechTranscriber(async () => ({ text: 'x' }))
    try {
      const url = raw(path)
      const result = await executeTool(
        audio,
        { action: 'transcribe', url },
        { session },
      )
      expect(result.isError).toBeFalsy()
    } finally {
      setVideoSpeechTranscriber(undefined)
    }
    expect(log).toEqual(ONLY_A_BLANK_TAB)
    expect(Buffer.from(decoded() ?? []).toString()).toBe('memo')
  })

  it('neither opens nor downloads a file of another conversation', async () => {
    // Roo's server hands its files to a plain download.
    let served = 0
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => {
        served += 1
        return new Response('memo')
      },
    })
    const path = join(outputDir, 'private.wav')
    writeFileSync(path, 'private')
    const { session, log } = browser()
    setOwnServerPort(server.port)
    setVideoSpeechTranscriber(async () => ({ text: 'x' }))
    setAudioConverter(async () => {
      throw new Error('not reached')
    })
    try {
      const url = raw(path, `http://127.0.0.1:${server.port}/files/raw`)
      const result = await withBrowserOutputFileAccess(
        createBrowserOutputFileAccess(),
        () => executeTool(audio, { action: 'transcribe', url }, { session }),
      )
      expect(result.isError).toBe(true)
      expect(JSON.stringify(result.content)).toContain(
        'not produced in this conversation',
      )
    } finally {
      setAudioConverter(undefined)
      setVideoSpeechTranscriber(undefined)
      setOwnServerPort(9105)
      await server.stop(true)
    }
    expect({ log, served }).toEqual({ log: [], served: 0 })
  })
})
