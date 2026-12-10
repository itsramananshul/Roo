/**
 * WAV for the on-device engines. MediaRecorder only produces WebM/Ogg, which
 * AVFoundation (Apple's speech helper) and whisper.cpp cannot read, so the
 * recording is decoded with Web Audio and re-encoded as 16 kHz mono 16-bit PCM:
 * the format both engines' models run at, and a quarter the size of 48 kHz.
 */

export const LOCAL_SAMPLE_RATE = 16_000

/**
 * Below this peak a clip holds no sound at all. macOS hands an app pure
 * silence, not an error, when its microphone access is missing or stale.
 */
const SILENCE_PEAK = 1e-4

export function isSilentRecording(samples: Float32Array): boolean {
  for (const sample of samples) {
    if (Math.abs(sample) >= SILENCE_PEAK) return false
  }
  return true
}

/** A RIFF/WAVE file of 16-bit little-endian PCM, one channel. */
export function encodeWav(samples: Float32Array, sampleRate: number): Blob {
  const dataBytes = samples.length * 2
  const buffer = new ArrayBuffer(44 + dataBytes)
  const view = new DataView(buffer)
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) {
      view.setUint8(offset + i, text.charCodeAt(i))
    }
  }
  ascii(0, 'RIFF')
  view.setUint32(4, 36 + dataBytes, true)
  ascii(8, 'WAVE')
  ascii(12, 'fmt ')
  view.setUint32(16, 16, true) // fmt chunk size
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true) // byte rate
  view.setUint16(32, 2, true) // block align
  view.setUint16(34, 16, true) // bits per sample
  ascii(36, 'data')
  view.setUint32(40, dataBytes, true)
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0))
    view.setInt16(
      44 + i * 2,
      clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff,
      true,
    )
  }
  return new Blob([buffer], { type: 'audio/wav' })
}

/**
 * Decodes a MediaRecorder clip and renders it down to 16 kHz mono WAV.
 * OfflineAudioContext with one output channel does the down-mix and the
 * resampling.
 */
export async function recordingToWav(
  recording: Blob,
): Promise<{ wav: Blob; silent: boolean }> {
  const bytes = await recording.arrayBuffer()
  const decoder = new AudioContext()
  let decoded: AudioBuffer
  try {
    decoded = await decoder.decodeAudioData(bytes)
  } finally {
    void decoder.close()
  }
  const frames = Math.max(1, Math.ceil(decoded.duration * LOCAL_SAMPLE_RATE))
  const offline = new OfflineAudioContext(1, frames, LOCAL_SAMPLE_RATE)
  const source = offline.createBufferSource()
  source.buffer = decoded
  source.connect(offline.destination)
  source.start()
  const samples = (await offline.startRendering()).getChannelData(0)
  return {
    wav: encodeWav(samples, LOCAL_SAMPLE_RATE),
    silent: isSilentRecording(samples),
  }
}
