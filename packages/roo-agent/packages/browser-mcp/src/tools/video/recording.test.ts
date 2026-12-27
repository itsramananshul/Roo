import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { Jimp } from 'jimp'
import { startCallBudget } from '../call-budget'
import type { ToolContext } from '../framework'
import { gifResult } from './actions'
import { pcmTimeline, setVideoSpeechTranscriber } from './audio'
import type { VideoCall } from './call'
import { recordClip } from './export'
import type { MediaItem } from './media'
import { PCM_SAMPLE_RATE } from './page-scripts'
import { captureMediaAudio, recognizeCaptured, SPEECH_PCM } from './transcript'

const LENGTH = 1

/** A one-second player that keeps time like a media element, `loop` included. */
class FakeVideo extends EventTarget {
  tagName = 'VIDEO'
  readyState = 4
  duration = LENGTH
  muted = false
  playbackRate = 1
  loop = true
  ended = false
  paused = true
  seeking = false
  textTracks = []
  /** The stream has data. Without it play() and a seek wait, as in a browser. */
  hasData = true
  private onData: (() => void)[] = []
  private at = 0
  private readonly timer = setInterval(() => this.tick(), 10)

  constructor(private readonly startsOverByItself: boolean) {
    super()
    if (startsOverByItself) this.loop = false
  }

  get currentTime(): number {
    return this.at
  }
  set currentTime(value: number) {
    this.at = value
    this.ended = false
    if (this.hasData) setTimeout(() => this.dispatchEvent(new Event('seeked')))
  }
  private tick(): void {
    if (this.paused || this.ended || !this.hasData) return
    this.at += 0.01 * this.playbackRate
    if (this.at < this.duration) return
    this.at = this.loop ? 0 : this.duration
    if (this.loop) return
    this.ended = true
    this.dispatchEvent(new Event('ended'))
    if (this.startsOverByItself) this.currentTime = 0
  }
  async play(): Promise<void> {
    this.paused = false
    if (!this.hasData) {
      await new Promise<void>((resolve) => this.onData.push(resolve))
    }
  }
  dataArrives(): void {
    this.hasData = true
    for (const go of this.onData) go()
  }
  pause(): void {
    this.paused = true
  }
  captureStream() {
    const tracks = [{ kind: 'audio', readyState: 'live' }]
    return { getTracks: () => tracks, getAudioTracks: () => tracks }
  }
  dispose(): void {
    clearInterval(this.timer)
  }
}

class FakeRecorder extends EventTarget {
  static isTypeSupported = () => true
  state = 'inactive'
  mimeType = 'audio/webm'
  ondataavailable: (event: { data: Blob }) => void = () => {}
  start(): void {
    this.state = 'recording'
  }
  stop(): void {
    this.state = 'inactive'
    this.ondataavailable({ data: new Blob(['clip']) })
    this.dispatchEvent(new Event('stop'))
  }
}

class FakeAudioContext {
  sampleRate = 16_000
  destination = {}
  async resume(): Promise<void> {}
  async close(): Promise<void> {}
  createMediaStreamSource = () => ({ connect() {}, disconnect() {} })
  createScriptProcessor = () => ({ connect() {}, disconnect() {} })
}

/** A page with one player that really runs the recording scripts. */
function page(video: FakeVideo, clockSpeed = 1): ProtocolApi {
  const globals = {
    setTimeout: (run: () => void, ms = 0) => setTimeout(run, ms / clockSpeed),
    window: {},
    document: {
      querySelectorAll: (selector: string) =>
        selector === 'video, audio' ? [video] : [],
    },
    MediaRecorder: FakeRecorder,
    MediaStream: class {},
    AudioContext: FakeAudioContext,
  }
  return {
    Runtime: {
      evaluate: async ({ expression }: { expression: string }) => ({
        result: {
          value: await new Function(
            ...Object.keys(globals),
            `return ${expression}`,
          )(...Object.values(globals)),
        },
      }),
    },
  } as unknown as ProtocolApi
}

const ITEM: MediaItem = {
  index: 0,
  tag: 'video',
  title: '',
  src: 'blob:x',
  source: 'mse',
  drm: false,
  duration: LENGTH,
  currentTime: 0,
  paused: true,
  ended: false,
  muted: false,
  playbackRate: 1,
  readyState: 4,
  networkState: 1,
  videoWidth: 0,
  videoHeight: 0,
  rect: { x: 0, y: 0, width: 640, height: 360 },
  tracks: [],
}

describe.each([
  ['loops', false],
  ['is started over by its page', true],
])('recording a video that %s', (_name, startsOverByItself) => {
  const dir = mkdtempSync(join(tmpdir(), 'recording-test-'))
  const rooDir = process.env.ROO_DIR
  let video: FakeVideo
  afterEach(() => {
    video.dispose()
    process.env.ROO_DIR = rooDir
    if (rooDir === undefined) delete process.env.ROO_DIR
    rmSync(dir, { recursive: true, force: true })
  })

  function setup() {
    process.env.ROO_DIR = dir
    video = new FakeVideo(startsOverByItself)
    const session = page(video)
    // Stands in for the user pressing Stop.
    const ctx: ToolContext = {
      session: {} as BrowserSession,
      signal: AbortSignal.timeout(4_000),
    }
    return {
      ctx,
      session,
      item: ITEM,
      drive: async () => ({ session, item: ITEM }),
      budget: startCallBudget(ctx),
    }
  }

  it('stops the transcript recording at the end', async () => {
    const captured = await captureMediaAudio({
      ...setup(),
      from: 0,
      to: null,
      speed: 1,
      notes: [],
      format: SPEECH_PCM,
    })
    expect(captured.reached).toBe(LENGTH)
    expect(video.loop).toBe(!startsOverByItself)
  })

  it('records a live stream whose clock starts past the call limit', async () => {
    const live = new FakeVideo(false)
    live.duration = Number.POSITIVE_INFINITY
    live.currentTime = 3600
    const session = page(live)
    const item: MediaItem = { ...ITEM, duration: 'live', currentTime: 3600 }
    const ctx: ToolContext = { session: {} as BrowserSession }
    const captured = await captureMediaAudio({
      ctx,
      session,
      item,
      drive: async () => ({ session, item }),
      from: 0,
      to: 3602,
      speed: 5,
      notes: [],
      budget: startCallBudget(ctx),
      format: SPEECH_PCM,
    })
    live.dispose()
    expect(captured.reached).toBe(3602)
  })

  it('does not end a live recording before its current clock when to is past it', async () => {
    const live = new FakeVideo(false)
    live.duration = Number.POSITIVE_INFINITY
    live.currentTime = 3600
    const session = page(live)
    const item: MediaItem = { ...ITEM, duration: 'live', currentTime: 3600 }
    const ctx: ToolContext = { session: {} as BrowserSession }
    const captured = await captureMediaAudio({
      ctx,
      session,
      item,
      drive: async () => ({ session, item }),
      from: 0,
      to: 60,
      speed: 5,
      notes: [],
      budget: startCallBudget(ctx),
      format: SPEECH_PCM,
    })
    live.dispose()
    expect(captured.reached).toBeGreaterThanOrEqual(3600)
  })

  it('stops a clip at the end', async () => {
    const clip = await recordClip({
      ...setup(),
      from: 0.2,
      to: LENGTH,
      audioOnly: true,
    })
    expect(clip.reached).toBe(LENGTH)
    expect(video.loop).toBe(!startsOverByItself)
  })

  it('refuses a clip that starts past the end', async () => {
    await expect(
      recordClip({ ...setup(), from: 2, to: 3, audioOnly: true }),
    ).rejects.toThrow('past its end')
  })

  it('does not call the end of the media the five minute clip limit', async () => {
    const clip = await recordClip({
      ...setup(),
      from: 0.5,
      to: 5,
      audioOnly: true,
    })
    expect(clip.reached).toBeCloseTo(LENGTH, 1)
    expect(clip.notes.join(' ')).not.toContain('5 minutes')
    expect(clip.notes.join(' ')).toContain('ends at')
  })
})

describe('a GIF range past the end of the video', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gif-range-test-'))
  const rooDir = process.env.ROO_DIR
  afterEach(() => {
    process.env.ROO_DIR = rooDir
    if (rooDir === undefined) delete process.env.ROO_DIR
    rmSync(dir, { recursive: true, force: true })
  })

  it('reports the range it could take', async () => {
    process.env.ROO_DIR = dir
    const jpeg = await new Jimp({ width: 4, height: 4 }).getBuffer('image/jpeg')
    const encoded = Buffer.from(jpeg).toString('base64')
    const session = {
      Runtime: {
        evaluate: async ({ expression }: { expression: string }) => {
          if (expression.includes('out.signature')) {
            return {
              result: {
                value: {
                  time: 11.5,
                  seeked: true,
                  signature: new Array(144).fill(128),
                  jpeg: encoded,
                  width: 4,
                  height: 4,
                },
              },
            }
          }
          if (expression.includes('state.playbackRate')) {
            return { result: { value: { resumed: true } } }
          }
          if (expression.includes('playbackRate')) {
            return {
              result: {
                value: {
                  currentTime: 11,
                  paused: true,
                  muted: false,
                  playbackRate: 1,
                },
              },
            }
          }
          return { result: { value: true } }
        },
      },
    } as unknown as ProtocolApi
    const item: MediaItem = { ...ITEM, duration: 12 }
    const ctx: ToolContext = { session: {} as BrowserSession }
    const call = {
      ctx,
      session,
      page: { url: 'https://example.com/watch', title: 'Demo' },
      target: { kind: 'media', index: 0, item },
      args: {
        action: 'gif',
        page: 1,
        from: 11,
        to: 30,
        source: 'auto',
        speed: 1,
        maxChars: 1000,
      },
      notes: [],
      budget: startCallBudget(ctx),
    } as unknown as VideoCall
    const result = await gifResult(call)
    const text = result.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n')
    expect(text).toContain('Saved a GIF of 00:11–00:12')
    expect(text).not.toContain('00:11–00:30')
    expect(result.structuredContent).toMatchObject({ from: 11, to: 12 })
  })
})

describe('recording a stream that stops loading', () => {
  let video: FakeVideo
  afterEach(() => video.dispose())

  function setup(input: { signal?: AbortSignal; clockSpeed?: number } = {}) {
    video = new FakeVideo(false)
    video.hasData = false
    const session = page(video, input.clockSpeed)
    const ctx: ToolContext = {
      session: {} as BrowserSession,
      signal: input.signal,
    }
    const base = {
      ctx,
      session,
      item: ITEM,
      drive: async () => ({ session, item: ITEM }),
      budget: startCallBudget(ctx),
    }
    return {
      transcript: () =>
        captureMediaAudio({
          ...base,
          from: 0,
          to: null,
          speed: 2,
          notes: [],
          format: SPEECH_PCM,
        }),
      clip: () => recordClip({ ...base, from: 0, to: LENGTH, audioOnly: true }),
    }
  }

  /** Resolves when `work` hangs, so that the test fails instead of hanging. */
  const withinSeconds = (work: Promise<unknown>) =>
    Promise.race([work, Bun.sleep(3_000)])

  function expectPutBack() {
    expect(video).toMatchObject({
      paused: true,
      muted: false,
      playbackRate: 1,
      loop: true,
    })
  }

  it.each(['transcript', 'clip'] as const)(
    'ends the %s with an error and puts the player back',
    async (what) => {
      const work = setup({ clockSpeed: 200 })[what]()
      await expect(withinSeconds(work)).rejects.toThrow('no data is arriving')
      expectPutBack()
    },
  )

  it.each(['transcript', 'clip'] as const)(
    'lets Stop end the %s while the player still waits',
    async (what) => {
      const stop = new AbortController()
      // Fast enough to be waiting in play() when Stop comes, not to give up.
      const work = setup({ signal: stop.signal, clockSpeed: 100 })[what]()
      setTimeout(() => stop.abort(), 250)
      await expect(withinSeconds(work)).rejects.toThrow()
      expectPutBack()
      // Data that arrives later must not start the recording after all.
      video.dataArrives()
      await Bun.sleep(150)
      expectPutBack()
    },
  )
})

describe('a short quiet sentence in a long silent recording', () => {
  afterEach(() => setVideoSpeechTranscriber(undefined))

  it('is still sent to the speech engine', async () => {
    let calls = 0
    setVideoSpeechTranscriber(async () => {
      calls++
      return { text: 'quiet words', engine: 'test-engine' }
    })
    const pcm = new Int16Array(PCM_SAMPLE_RATE * 30)
    for (let i = PCM_SAMPLE_RATE * 2; i < PCM_SAMPLE_RATE * 4; i++) {
      pcm[i] = Math.round(Math.sin(i / 5) * 655)
    }
    const ctx: ToolContext = { session: {} as BrowserSession }
    const result = await recognizeCaptured({
      ctx,
      captured: {
        pcm,
        timeline: pcmTimeline({
          from: 0,
          sampleRate: PCM_SAMPLE_RATE,
          speed: 1,
        }),
        speed: 1,
      },
      budget: startCallBudget(ctx),
    })
    expect(calls).toBe(1)
    expect(result.lines.map((line) => line.text)).toEqual(['quiet words'])
  })

  it('leaves a recording of silence alone', async () => {
    let calls = 0
    setVideoSpeechTranscriber(async () => {
      calls++
      return { text: 'never', engine: 'test-engine' }
    })
    const ctx: ToolContext = { session: {} as BrowserSession }
    const result = await recognizeCaptured({
      ctx,
      captured: {
        pcm: new Int16Array(PCM_SAMPLE_RATE * 30),
        timeline: pcmTimeline({
          from: 0,
          sampleRate: PCM_SAMPLE_RATE,
          speed: 1,
        }),
        speed: 1,
      },
      budget: startCallBudget(ctx),
    })
    expect(calls).toBe(0)
    expect(result.lines).toEqual([])
  })
})
