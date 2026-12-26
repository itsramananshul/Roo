import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'

/** What was sent, and what the fake speech engine answers. */
let sent: string[] = []
let answer: (audio: string) => string = () => 'words'
mock.module('../transcriptionClient', () => ({
  transcribeRecording: async ({ audio }: { audio: Blob }) => {
    const heard = await audio.text()
    sent.push(heard)
    return answer(heard)
  },
}))
/** Set by a test to say that the sound is quiet now, and a moment later. */
let quiet: () => void = () => {}
let overlapEnds: () => void = () => {}
mock.module('../quietSpot', () => ({
  cutAtQuietSpot: (_: unknown, signal: AbortSignal, startNext: () => void) =>
    new Promise<void>((resolve) => {
      quiet = () => {
        if (!signal.aborted) startNext()
      }
      overlapEnds = resolve
    }),
}))
mock.module('../wav', () => ({
  recordingToWav: async (audio: Blob) => {
    const text = await audio.text()
    return { wav: new Blob([`wav ${text}`]), silent: text === 'silence' }
  },
}))

const { createRecorderEngine } = await import('./recorderEngine')

class FakeTrack extends EventTarget {
  readyState = 'live'
  stop() {
    this.readyState = 'ended'
  }
}

class FakeRecorder extends EventTarget {
  static isTypeSupported = () => true
  state = 'inactive'
  mimeType = 'audio/webm'
  start() {
    this.state = 'recording'
    recorders.push(this)
  }
  stop() {
    this.state = 'inactive'
    const data: Blob = new Blob([sounds[recorders.indexOf(this)] ?? 'sound'])
    recorded.push(new WeakRef(data))
    this.dispatchEvent(Object.assign(new Event('dataavailable'), { data }))
    this.dispatchEvent(new Event('stop'))
  }
}

let recorders: FakeRecorder[] = []
let recorded: WeakRef<Blob>[] = []
/** What each recorder hears. */
let sounds: string[] = []

const saved = {
  recorder: Object.getOwnPropertyDescriptor(globalThis, 'MediaRecorder'),
  devices: Object.getOwnPropertyDescriptor(navigator, 'mediaDevices'),
}
let track: FakeTrack
const realSetTimeout = globalThis.setTimeout
const realNow = performance.now
let now = 0
/** Lets the ten minutes of a piece pass. */
let pieceIsLong: () => void = () => {}

beforeEach(() => {
  recorders = []
  recorded = []
  sounds = []
  sent = []
  answer = () => 'words'
  // Every recording here is long enough to carry words.
  now = 0
  performance.now = () => (now += 1000)
  globalThis.setTimeout = ((run: () => void, ms: number) => {
    if (ms < 60_000) return realSetTimeout(run, ms)
    pieceIsLong = run
    return 0
  }) as typeof setTimeout
  track = new FakeTrack()
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] }
  Object.defineProperty(globalThis, 'MediaRecorder', {
    configurable: true,
    value: FakeRecorder,
  })
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: async () => stream },
  })
})

afterEach(() => {
  const restore = (
    target: object,
    key: string,
    descriptor: PropertyDescriptor | undefined,
  ) => {
    if (descriptor) Object.defineProperty(target, key, descriptor)
    else Reflect.deleteProperty(target, key)
  }
  globalThis.setTimeout = realSetTimeout
  performance.now = realNow
  restore(globalThis, 'MediaRecorder', saved.recorder)
  restore(navigator, 'mediaDevices', saved.devices)
})

const options = {
  target: 'provider' as 'provider' | 'local',
  language: 'en',
  providerId: null,
  model: '',
}
/** Set by a test to change the settings after the recording has begun. */
let using: () => typeof options
const engine = (target: 'provider' | 'local' = 'provider') => {
  using = () => ({ ...options, target })
  return createRecorderEngine(async () => using())
}

const settle = () => new Promise((resolve) => realSetTimeout(resolve, 5))

/** Records one piece per sound, cut at quiet spots. */
async function record(target: 'provider' | 'local', ...pieces: string[]) {
  sounds = pieces
  const session = await engine(target).start({ onPhase: () => {} })
  for (let cut = 1; cut < pieces.length; cut++) {
    pieceIsLong()
    await settle()
    expect(recorders).toHaveLength(cut)
    quiet()
    overlapEnds()
    await settle()
  }
  return session
}

/** How many of the recorded sounds are still in memory. */
const inMemory = async () => {
  for (let i = 0; i < 3; i++) {
    await settle()
    Bun.gc(true)
  }
  return recorded.filter((sound) => sound.deref()).length
}

const failing = () => {
  throw new Error('no network')
}

describe('recorder engine', () => {
  it('says so when the microphone goes away while recording', async () => {
    let lost = 0
    await engine().start({ onPhase: () => {}, onMicLost: () => lost++ })
    track.dispatchEvent(new Event('ended'))
    expect(lost).toBe(1)
  })

  it('does not report a lost microphone after a normal stop', async () => {
    let lost = 0
    const session = await engine().start({
      onPhase: () => {},
      onMicLost: () => lost++,
    })
    await session.stop()
    track.dispatchEvent(new Event('ended'))
    expect(lost).toBe(0)
  })

  it('sends the same recording again after a failure', async () => {
    const session = await record('provider', 'hello')
    answer = failing
    await expect(session.stop()).rejects.toThrow('no network')
    await expect(session.retry?.()).rejects.toThrow('no network')
    answer = () => 'Hello.'
    expect(await session.retry?.()).toBe('Hello.')
    expect(sent).toEqual(['hello', 'hello', 'hello'])
  })

  it('tries again with the settings of that moment', async () => {
    const session = await record('provider', 'hello')
    answer = failing
    await session.stop().catch(() => {})
    answer = (audio) => audio
    using = () => ({ ...options, target: 'local' })
    expect(await session.retry?.()).toBe('wav hello')
  })

  it('goes by the settings of now for every piece', async () => {
    const session = await record('provider', 'one', 'two')
    answer = (audio) => {
      using = () => ({ ...options, target: 'local' })
      return audio
    }
    expect(await session.stop()).toBe('one wav two')
  })

  it('sends nothing while the settings do not allow it', async () => {
    const session = await record('provider', 'hello')
    using = () => {
      throw new Error('cannot read recordings')
    }
    await expect(session.stop()).rejects.toThrow('cannot read recordings')
    expect(sent).toEqual([])
    using = () => options
    expect(await session.retry?.()).toBe('words')
    expect(sent).toEqual(['hello'])
  })

  it('sends no further piece once it is paused', async () => {
    const session = await record('provider', 'one', 'two', 'three')
    answer = (audio) => {
      session.pause?.()
      return audio
    }
    await expect(session.stop()).rejects.toMatchObject({ code: 'interrupted' })
    expect(sent).toEqual(['one'])
    answer = (audio) => audio
    expect(await session.retry?.()).toBe('one two three')
  })

  it('sends nothing when it was paused before the first piece', async () => {
    const session = await record('provider', 'one')
    session.pause?.()
    await expect(session.stop()).rejects.toMatchObject({ code: 'interrupted' })
    expect(sent).toEqual([])
    await session.retry?.()
    expect(sent).toEqual(['one'])
  })

  it('lets go of the sound once it has the words', async () => {
    const session = await record('provider', 'one', 'two', 'three')
    answer = failing
    await session.stop().catch(() => {})
    expect(await inMemory()).toBe(3)
    answer = () => 'words'
    await session.retry?.()
    // The recorders and the session are still there, as in a closed notice.
    expect(await inMemory()).toBe(0)
    expect([recorders.length, Boolean(session.retry)]).toEqual([3, true])
  })

  it('lets go of the sound when it is thrown away', async () => {
    const session = await record('provider', 'one', 'two', 'three')
    answer = failing
    await session.stop().catch(() => {})
    session.cancel()
    expect(await inMemory()).toBe(0)
    await expect(session.retry?.()).rejects.toThrow()
    expect(sent).toEqual(['one'])
    expect(recorders).toHaveLength(3)
  })

  it('sends a short recording in one piece', async () => {
    const session = await record('provider', 'short')
    expect(await session.stop()).toBe('words')
    expect(sent).toEqual(['short'])
  })

  it('sends a long recording in pieces and joins them in order', async () => {
    const session = await record('local', 'one', 'two', 'three')
    answer = (audio) => `${audio}.`
    expect(await session.stop()).toBe('wav one. wav two. wav three.')
    expect(recorders.every(({ state }) => state === 'inactive')).toBe(true)
  })

  it('keeps both pieces when it is stopped while they overlap', async () => {
    const session = await record('provider', 'one')
    sounds = ['one', 'two']
    pieceIsLong()
    await settle()
    quiet()
    expect(recorders.map(({ state }) => state)).toEqual([
      'recording',
      'recording',
    ])
    answer = (audio) => audio
    expect(await session.stop()).toBe('one two')
  })

  it('sends only the pieces that have no text yet', async () => {
    const session = await record('provider', 'one', 'two', 'three')
    answer = (audio) => (audio === 'two' ? failing() : audio)
    await expect(session.stop()).rejects.toThrow('no network')
    expect(sent).toEqual(['one', 'two'])
    sent = []
    answer = (audio) => audio
    expect(await session.retry?.()).toBe('one two three')
    expect(sent).toEqual(['two', 'three'])
  })

  it('does not cut any more once the recording has stopped', async () => {
    const session = await record('provider', 'one')
    pieceIsLong()
    await settle()
    await session.stop()
    quiet()
    await settle()
    expect(recorders).toHaveLength(1)
  })

  it('leaves out a last piece too short for words', async () => {
    const session = await record('provider', 'one', 'header')
    // Stopped in the very moment after the cut.
    performance.now = () => now
    answer = (audio) => (audio === 'header' ? failing() : audio)
    expect(await session.stop()).toBe('one')
  })

  it('leaves out a last piece without any sound data', async () => {
    const session = await record('provider', 'one', '')
    answer = (audio) => audio || failing()
    expect(await session.stop()).toBe('one')
  })

  it('takes a silent piece for a long pause', async () => {
    const session = await record('local', 'silence', 'words')
    expect(await session.stop()).toBe('words')
  })

  it('says so when every piece is silent', async () => {
    const session = await record('local', 'silence', 'silence')
    await expect(session.stop()).rejects.toMatchObject({ code: 'mic-silent' })
  })
})
