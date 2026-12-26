import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { startCallBudget } from '../call-budget'
import type { ToolContext } from '../framework'
import { recordClip } from './export'
import type { MediaItem } from './media'
import { captureMediaAudio, SPEECH_PCM } from './transcript'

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
    setTimeout(() => this.dispatchEvent(new Event('seeked')))
  }
  private tick(): void {
    if (this.paused || this.ended) return
    this.at += 0.01 * this.playbackRate
    if (this.at < LENGTH) return
    this.at = this.loop ? 0 : LENGTH
    if (this.loop) return
    this.ended = true
    this.dispatchEvent(new Event('ended'))
    if (this.startsOverByItself) this.currentTime = 0
  }
  async play(): Promise<void> {
    this.paused = false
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
function page(video: FakeVideo): ProtocolApi {
  const globals = {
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
})
