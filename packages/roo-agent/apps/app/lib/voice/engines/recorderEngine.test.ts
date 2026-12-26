import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'

mock.module('../transcriptionClient', () => ({
  transcribeRecording: async () => 'words',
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
  }
  stop() {
    this.state = 'inactive'
    this.dispatchEvent(new Event('stop'))
  }
}

const saved = {
  recorder: Object.getOwnPropertyDescriptor(globalThis, 'MediaRecorder'),
  devices: Object.getOwnPropertyDescriptor(navigator, 'mediaDevices'),
}
let track: FakeTrack

beforeEach(() => {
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
  restore(globalThis, 'MediaRecorder', saved.recorder)
  restore(navigator, 'mediaDevices', saved.devices)
})

const engine = () =>
  createRecorderEngine({
    target: 'provider',
    language: 'en',
    providerId: null,
    model: '',
  })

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
})
