import { describe, expect, it } from 'bun:test'
import { encodeWav, isSilentRecording, LOCAL_SAMPLE_RATE } from './wav'

describe('encodeWav', () => {
  it('writes a 16 kHz mono 16-bit PCM RIFF file', async () => {
    const samples = new Float32Array([0, 1, -1, 0.5, 2])
    const blob = encodeWav(samples, LOCAL_SAMPLE_RATE)
    expect(blob.type).toBe('audio/wav')
    const view = new DataView(await blob.arrayBuffer())
    const text = (offset: number) =>
      String.fromCharCode(...[0, 1, 2, 3].map((i) => view.getUint8(offset + i)))
    expect(view.byteLength).toBe(44 + samples.length * 2)
    expect(text(0)).toBe('RIFF')
    expect(text(8)).toBe('WAVE')
    expect(text(12)).toBe('fmt ')
    expect(text(36)).toBe('data')
    expect(view.getUint16(20, true)).toBe(1)
    expect(view.getUint16(22, true)).toBe(1)
    expect(view.getUint32(24, true)).toBe(16_000)
    expect(view.getUint16(34, true)).toBe(16)
    expect(view.getUint32(40, true)).toBe(samples.length * 2)
    expect(view.getInt16(44, true)).toBe(0)
    expect(view.getInt16(46, true)).toBe(32767)
    expect(view.getInt16(48, true)).toBe(-32768)
    // Out-of-range samples are clipped, not wrapped.
    expect(view.getInt16(52, true)).toBe(32767)
  })
})

describe('isSilentRecording', () => {
  it('is true when every sample is (near) zero, as when macOS blocks the mic', () => {
    expect(isSilentRecording(new Float32Array(16_000))).toBe(true)
    expect(isSilentRecording(new Float32Array([0, 2e-34, -1e-6]))).toBe(true)
  })

  it('is false for quiet but real sound', () => {
    expect(isSilentRecording(new Float32Array([0, 0.002, -0.001]))).toBe(false)
  })
})
