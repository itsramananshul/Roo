import { afterEach, describe, expect, it } from 'bun:test'
import { cutAtQuietSpot, QuietSpotFinder } from './quietSpot'

const RATE = 16_000
const FRAME = RATE / 100

/** Made-up sound: `loudness` gives the level at each moment. */
function search(seconds: number, loudness: (at: number) => number) {
  const finder = new QuietSpotFinder()
  for (let frame = 0; frame < seconds * 100; frame++) {
    const samples = new Float32Array(FRAME).map(
      (_, i) => loudness((frame * FRAME + i) / RATE) * (Math.random() * 2 - 1),
    )
    if (finder.push(samples, RATE)) return (frame + 1) / 100
  }
  return null
}

/** Words of 0.4 s with 0.1 s between them, and a pause in seconds 3.2 to 4. */
const talking = (at: number) => at % 5 < 3.2 || at % 5 > 4
const word = (at: number) => talking(at) && at % 0.5 < 0.4

function expectInPause(at: number | null) {
  expect(at).toBeGreaterThanOrEqual(30)
  expect((at ?? 0) % 5).toBeGreaterThan(3.6)
  expect((at ?? 0) % 5).toBeLessThanOrEqual(4)
}

describe('quiet spots', () => {
  it('waits for a pause between sentences, not between words', () => {
    expectInPause(search(60, (t) => (word(t) ? 0.2 : 0.0002)))
  })

  it('finds the pause in a noisy room', () => {
    expectInPause(search(60, (t) => (word(t) ? 0.2 : 0.03)))
  })

  it('does not take a quiet speaker for a pause after a loud one', () => {
    const level = (t: number) => (t < 29 ? 0.5 : 0.01)
    expectInPause(search(60, (t) => (word(t) ? level(t) : 0.0002)))
  })

  it('settles for the gap between two words when nobody ever pauses', () => {
    const at = search(700, (t) => (t % 0.5 < 0.35 ? 0.2 : 0.0002)) ?? 0
    // Long after the first gaps, and past the word before this one.
    expect(at).toBeGreaterThan(300)
    expect((at - 0.001) % 0.5).toBeGreaterThan(0.45)
  })

  it('hears a pause again after sound was missed', () => {
    const finder = new QuietSpotFinder()
    const quiet = new Float32Array(FRAME)
    for (let i = 0; i < 2999; i++) finder.push(quiet, RATE)
    finder.missed()
    expect(finder.push(quiet, RATE)).toBe(false)
    let waited = 1
    while (!finder.push(quiet, RATE)) waited++
    expect(waited / 100).toBeGreaterThanOrEqual(0.48)
  })
})

describe('cutting a live track', () => {
  const key = 'MediaStreamTrackProcessor'
  afterEach(() => {
    Reflect.deleteProperty(globalThis, key)
  })

  /** A track of `seconds` of silence; says how much of it was read. */
  function silentTrack(seconds: number) {
    const heard = { ms: 0 }
    const frame = (timestamp: number) => ({
      timestamp,
      duration: 10_000,
      numberOfFrames: FRAME,
      sampleRate: RATE,
      copyTo: (into: Float32Array) => into.fill(0),
      close: () => {
        heard.ms = timestamp / 1000 + 10
      },
    })
    let at = 0
    class Processor {
      readable = new ReadableStream(
        {
          pull(controller) {
            if (at >= seconds * 1e6) return controller.close()
            controller.enqueue(frame(at))
            at += 10_000
          },
        },
        { highWaterMark: 0 },
      )
    }
    Object.assign(globalThis, { [key]: Processor })
    return heard
  }
  const cut = (startNext: () => void, signal = new AbortController().signal) =>
    cutAtQuietSpot({} as MediaStreamTrack, signal, startNext)

  it('ends the old piece a tenth of a second after the new one began', async () => {
    const heard = silentTrack(60)
    let startedAt = 0
    await cut(() => {
      startedAt = heard.ms
    })
    expect(startedAt).toBe(30_000)
    expect(heard.ms - startedAt).toBeGreaterThanOrEqual(100)
    expect(heard.ms - startedAt).toBeLessThanOrEqual(120)
  })

  it('starts no piece when the track ends or cannot be read', async () => {
    let started = 0
    silentTrack(5)
    await cut(() => started++)
    Reflect.deleteProperty(globalThis, key)
    await cut(() => started++)
    silentTrack(60)
    await cut(() => started++, AbortSignal.abort())
    expect(started).toBe(0)
  })
})
