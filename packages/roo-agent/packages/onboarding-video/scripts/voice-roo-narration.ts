/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Speaks the RooLaunch narration (src/roo/narration.ts), one 48 kHz clip
 * per scene, trimmed of leading and trailing silence, into
 * public/roo-launch/voice/<scene>.wav. Then writes src/roo/narrationTiming.ts
 * with each clip's length, which the timeline uses to give every scene room
 * for its line, and public/roo-launch/voice/_preview.wav, every line in
 * order with short gaps, for listening to the whole voiceover. Local only:
 * no paid TTS.
 *
 *   bun scripts/voice-roo-narration.ts           # speak new or changed lines
 *   bun scripts/voice-roo-narration.ts --fresh   # speak every line again
 *
 * A line whose clip already exists, spoken by the same voice from the same
 * text, is kept as it is, so an approved take survives later renders (Kokoro
 * does not give the same take twice).
 *
 * The voice is NARRATION_VOICE in src/roo/narration.ts, the one place it is
 * set. While that is null this script generates nothing and exits.
 *
 * - 'kokoro:<voice>' (e.g. 'kokoro:af_heart') speaks through Kokoro-82M
 *   (Apache-2.0) with mlx-audio. Set ROO_TTS_PYTHON to the python of a venv
 *   with mlx-audio and misaki[en], and optionally ROO_TTS_GEN to a wrapper
 *   script standing in for `-m mlx_audio.tts.generate` (for example one that
 *   points misaki at Homebrew's espeak-ng). The model is downloaded once from
 *   Hugging Face; after that it runs offline. Its 24 kHz output is upsampled
 *   to 48 kHz here.
 * - Any other value is a macOS `say` voice name; 'system' leaves out -v so
 *   `say` uses the Spoken Content voice.
 *
 * Clips are lossless 16-bit WAV; the only lossy encode is the final mix
 * (AAC, 160 kbps) when the video renders.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  NARRATION,
  NARRATION_RATE,
  NARRATION_VOICE,
} from '../src/roo/narration'
import { CLIPS_VOICE, NARRATION_CLIPS } from '../src/roo/narrationTiming'

if (NARRATION_VOICE === null) {
  console.log(
    'No narration voice chosen (NARRATION_VOICE in src/roo/narration.ts); skipping.',
  )
  process.exit(0)
}
const VOICE: string = NARRATION_VOICE
const KOKORO_PREFIX = 'kokoro:'
const KOKORO_MODEL = 'mlx-community/Kokoro-82M-bf16'
const kokoroVoice = VOICE.startsWith(KOKORO_PREFIX)
  ? VOICE.slice(KOKORO_PREFIX.length)
  : null
const RATE = NARRATION_RATE
const SR = 48000
const FRESH = process.argv.includes('--fresh')
const PREVIEW_GAP = 0.6 // seconds of silence between lines in the preview
const FPS = 30
const ROOT = join(import.meta.dir, '..')
const OUT_DIR = join(ROOT, 'public', 'roo-launch', 'voice')
const TIMING = join(ROOT, 'src', 'roo', 'narrationTiming.ts')

/** Mono 16-bit PCM samples from a WAV file at SR, skipping non-data chunks. */
function readWav(path: string): Int16Array {
  const buf = readFileSync(path)
  let offset = 12
  let channels = 1
  let rate = SR
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4)
    const size = buf.readUInt32LE(offset + 4)
    if (id === 'fmt ') {
      channels = buf.readUInt16LE(offset + 10)
      rate = buf.readUInt32LE(offset + 12)
    }
    if (id === 'data') {
      if (channels !== 1) throw new Error(`${path}: expected mono`)
      const view = buf.subarray(offset + 8, offset + 8 + size)
      const pcm = new Int16Array(
        view.buffer.slice(view.byteOffset, view.byteOffset + view.length),
      )
      if (rate === SR) return pcm
      if (rate * 2 === SR) return upsample2x(pcm)
      throw new Error(`${path}: ${rate} Hz, expected ${SR} or ${SR / 2}`)
    }
    offset += 8 + size + (size % 2)
  }
  throw new Error(`${path}: no data chunk`)
}

/**
 * Doubles the sample rate with a Blackman-windowed sinc interpolator: even
 * output samples are the input, odd ones are interpolated half-way between.
 */
function upsample2x(input: Int16Array): Int16Array {
  const HALF = 32 // taps on each side
  const taps = new Float64Array(HALF * 2)
  for (let k = 0; k < HALF * 2; k++) {
    const x = k - HALF + 0.5 // distance from the half-sample point
    const sinc = Math.sin(Math.PI * x) / (Math.PI * x)
    const n = (k + 0.5) / (HALF * 2)
    const w =
      0.42 - 0.5 * Math.cos(2 * Math.PI * n) + 0.08 * Math.cos(4 * Math.PI * n)
    taps[k] = sinc * w
  }
  const out = new Int16Array(input.length * 2)
  for (let i = 0; i < input.length; i++) {
    out[i * 2] = input[i]
    let acc = 0
    for (let k = 0; k < HALF * 2; k++) {
      const j = i + k - HALF + 1
      if (j >= 0 && j < input.length) acc += input[j] * taps[k]
    }
    out[i * 2 + 1] = Math.max(-32768, Math.min(32767, Math.round(acc)))
  }
  return out
}

function writeWav(path: string, samples: Int16Array) {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + samples.length * 2, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(SR, 24)
  header.writeUInt32LE(SR * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(samples.length * 2, 40)
  writeFileSync(
    path,
    Buffer.concat([header, Buffer.from(samples.buffer, samples.byteOffset)]),
  )
}

/** First and last sample above -45 dBFS, padded by 30 ms. */
function speechBounds(samples: Int16Array): [number, number] {
  const threshold = 32768 * 10 ** (-45 / 20)
  let first = 0
  while (first < samples.length && Math.abs(samples[first]) < threshold) first++
  let last = samples.length - 1
  while (last > first && Math.abs(samples[last]) < threshold) last--
  const pad = Math.round(0.03 * SR)
  return [Math.max(0, first - pad), Math.min(samples.length, last + pad)]
}

/** Writes `text` spoken by VOICE to `path` (16-bit mono WAV). */
function speak(text: string, path: string, prefix: string) {
  if (kokoroVoice !== null) {
    const python = process.env.ROO_TTS_PYTHON
    if (!python)
      throw new Error(
        'ROO_TTS_PYTHON is not set: point it at the python of a venv with mlx-audio and misaki[en] (see the header of this script).',
      )
    const gen = process.env.ROO_TTS_GEN
    const result = spawnSync(
      python,
      [
        ...(gen ? [gen] : ['-m', 'mlx_audio.tts.generate']),
        '--model',
        KOKORO_MODEL,
        '--voice',
        kokoroVoice,
        // Kokoro's voice ids start with their language: a(merican), b(ritish), ...
        '--lang_code',
        kokoroVoice.charAt(0),
        '--text',
        text,
        '--output_path',
        OUT_DIR,
        '--file_prefix',
        prefix,
        '--audio_format',
        'wav',
        '--join_audio',
      ],
      { encoding: 'utf8' },
    )
    if (result.status !== 0 || !existsSync(path))
      throw new Error(`Kokoro failed for ${prefix}: ${result.stderr}`)
    return
  }
  const result = spawnSync(
    'say',
    [
      // 'system' leaves out -v so `say` uses the Spoken Content voice.
      ...(VOICE === 'system' ? [] : ['-v', VOICE]),
      '-r',
      String(RATE),
      '-o',
      path,
      '--file-format=WAVE',
      `--data-format=LEI16@${SR}`,
      text,
    ],
    { encoding: 'utf8' },
  )
  if (result.status !== 0)
    throw new Error(`say failed for ${prefix}: ${result.stderr}`)
}

mkdirSync(OUT_DIR, { recursive: true })
const spoken: Int16Array[] = []
const clips: Record<string, { text: string; frames: number }> = {}
for (const [id, line] of Object.entries(NARRATION)) {
  if (!line) continue
  const clip = join(OUT_DIR, `${id}.wav`)
  const keep =
    !FRESH &&
    CLIPS_VOICE === VOICE &&
    NARRATION_CLIPS[id]?.text === line.text &&
    existsSync(clip)
  let trimmed: Int16Array
  if (keep) {
    trimmed = readWav(clip)
  } else {
    const raw = join(OUT_DIR, `${id}.raw.wav`)
    speak(line.text, raw, `${id}.raw`)
    const samples = readWav(raw)
    const [start, end] = speechBounds(samples)
    trimmed = samples.slice(start, end)
    writeWav(clip, trimmed)
    spawnSync('rm', ['-f', raw])
  }
  spoken.push(trimmed)
  clips[id] = {
    text: line.text,
    frames: Math.ceil((trimmed.length / SR) * FPS),
  }
  console.log(
    `${id.padEnd(14)} ${(trimmed.length / SR).toFixed(2)} s  ${keep ? '(kept) ' : ''}${line.text}`,
  )
}

const quote = (text: string) =>
  `'${text.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
const body = Object.entries(clips)
  .map(
    ([id, clip]) =>
      `  ${id}: { text: ${quote(clip.text)}, frames: ${clip.frames} },`,
  )
  .join('\n')
writeFileSync(
  TIMING,
  `/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Generated by scripts/voice-roo-narration.ts; do not edit. Length of each
 * spoken narration clip in frames at ${FPS} fps, spoken by CLIPS_VOICE.
 */

export const CLIPS_VOICE: string | null = ${quote(VOICE)}

// biome-ignore format: generated, one clip per line
export const NARRATION_CLIPS: Record<string, { text: string; frames: number }> = {
${body}
}
`,
)
// Every line in order, with short gaps, to hear the whole voiceover at once.
const gap = new Int16Array(Math.round(PREVIEW_GAP * SR))
const preview = new Int16Array(
  spoken.reduce((sum, clip) => sum + clip.length + gap.length, 0),
)
let at = 0
for (const clip of spoken) {
  preview.set(clip, at)
  at += clip.length + gap.length
}
writeWav(join(OUT_DIR, '_preview.wav'), preview)

const total = Object.values(clips).reduce((sum, c) => sum + c.frames, 0)
const words = Object.values(clips).reduce(
  (sum, c) => sum + c.text.split(/\s+/).length,
  0,
)
console.log(
  `voice ${VOICE}: ${Object.keys(clips).length} clips, ${words} words, ${(total / FPS).toFixed(1)} s of speech`,
)
