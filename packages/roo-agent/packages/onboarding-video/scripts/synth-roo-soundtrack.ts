/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Synthesises the RooLaunch soundtrack: an original, royalty-free music
 * bed plus UI sound effects, mixed under the narration clips from
 * scripts/voice-roo-narration.ts, written as public/roo-launch/soundtrack.wav
 * (48 kHz stereo); music only while no narration voice is chosen. The Roo launch video's music is not reused: its
 * licence is unknown. The music is generated here, not sampled, and the
 * output is deterministic.
 *
 * The music bed sits 8 dB under the voice and ducks to 18 dB under it
 * while a line plays, and the mix is normalised to
 * -16 LUFS integrated (ITU-R BS.1770 gating, measured here) with peaks held
 * under -1.5 dBFS. It also writes public/roo-launch/captions.vtt, one cue per
 * narration line, timed from the same timeline.
 *
 * It reads src/roo/timeline.ts so the music follows the cut: a minor,
 * hushed bed under Act 1, a riser into the logo hit, a brighter groove for
 * the reveal and features, a filtered breath under the privacy section and
 * a final chord under the download card. Whooshes land on every cut,
 * clicks/typing/chimes on the cues the scenes declare.
 *
 *   bun scripts/voice-roo-narration.ts   # first, when the narration changes
 *   bun scripts/synth-roo-soundtrack.ts
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { NARRATION_VOICE } from '../src/roo/narration'
import { CLIPS_VOICE, NARRATION_CLIPS } from '../src/roo/narrationTiming'
import {
  BEAT,
  BPM,
  FPS,
  PLACED_SCENES,
  ROO_TOTAL_FRAMES,
  type SceneId,
} from '../src/roo/timeline'

const SR = 48000
const TOTAL = Math.ceil((ROO_TOTAL_FRAMES / FPS) * SR)
const BEAT_SEC = 60 / BPM
const PUBLIC = join(import.meta.dir, '..', 'public', 'roo-launch')
const OUT = join(PUBLIC, 'soundtrack.wav')
const CAPTIONS = join(PUBLIC, 'captions.vtt')
const TARGET_LUFS = -16
const PEAK_CEILING = 10 ** (-1.5 / 20)
const MUSIC_UNDER_VOICE_DB = 18
const MUSIC_BED_DB = 8

/* ---------------------------------------------------------------- buses */

const dryL = new Float32Array(TOTAL)
const dryR = new Float32Array(TOTAL)
const pumpL = new Float32Array(TOTAL) // pad + bass, ducked by the kick
const pumpR = new Float32Array(TOTAL)
const verbIn = new Float32Array(TOTAL) // mono send to the reverb

type Bus = 'dry' | 'pump'

function write(bus: Bus, i: number, v: number, pan: number, send: number) {
  if (i < 0 || i >= TOTAL) return
  const l = v * Math.cos((pan + 1) * (Math.PI / 4))
  const r = v * Math.sin((pan + 1) * (Math.PI / 4))
  if (bus === 'dry') {
    dryL[i] += l
    dryR[i] += r
  } else {
    pumpL[i] += l
    pumpR[i] += r
  }
  verbIn[i] += v * send
}

let seed = 1234567
function noise(): number {
  seed = (seed * 1664525 + 1013904223) >>> 0
  return seed / 2147483648 - 1
}

const midi = (n: number) => 440 * 2 ** ((n - 69) / 12)
const frameToSec = (f: number) => f / FPS
const sceneFrom = (id: SceneId) =>
  PLACED_SCENES.find((s) => s.id === id)?.from ?? null

/* --------------------------------------------------------------- voices */

/** Two detuned saws through a resonant low-pass; slow swell. */
function pad(
  t0: number,
  dur: number,
  note: number,
  gain: number,
  cutoff: number,
) {
  const start = Math.floor(t0 * SR)
  const len = Math.floor((dur + 1.2) * SR)
  const f = midi(note)
  let p1 = 0
  let p2 = 0.37
  let low = 0
  let band = 0
  const fc = 2 * Math.sin((Math.PI * cutoff) / SR)
  const q = 0.6
  for (let k = 0; k < len; k++) {
    const t = k / SR
    const env =
      Math.min(1, t / 0.45) * (t < dur ? 1 : Math.exp(-(t - dur) / 0.35))
    p1 += (f * 1.003) / SR
    p2 += (f * 0.997) / SR
    const saw = (p1 % 1) * 2 - 1 + ((p2 % 1) * 2 - 1)
    low += fc * band
    const high = saw - low - q * band
    band += fc * high
    const v = low * env * gain
    write('pump', start + k, v, (note % 5) / 5 - 0.4, 0.35)
  }
}

/** FM pluck: bright attack, quick decay. */
function pluck(
  t0: number,
  note: number,
  gain: number,
  pan: number,
  decay = 0.28,
) {
  const start = Math.floor(t0 * SR)
  const len = Math.floor(decay * 5 * SR)
  const f = midi(note)
  for (let k = 0; k < len; k++) {
    const t = k / SR
    const env = Math.exp(-t / decay) * Math.min(1, t / 0.003)
    const index = 2.2 * Math.exp(-t / 0.06)
    const v = Math.sin(
      2 * Math.PI * f * t + index * Math.sin(2 * Math.PI * f * 2 * t),
    )
    write('dry', start + k, v * env * gain, pan, 0.3)
  }
}

function bass(t0: number, dur: number, note: number, gain: number) {
  const start = Math.floor(t0 * SR)
  const len = Math.floor((dur + 0.08) * SR)
  const f = midi(note)
  for (let k = 0; k < len; k++) {
    const t = k / SR
    const env =
      Math.min(1, t / 0.006) * (t < dur ? 1 : Math.exp(-(t - dur) / 0.03))
    const raw =
      Math.sin(2 * Math.PI * f * t) + 0.35 * Math.sin(4 * Math.PI * f * t)
    write('pump', start + k, Math.tanh(raw * 1.4) * env * gain, 0, 0)
  }
}

const kickTimes: number[] = []
function kick(t0: number, gain: number) {
  kickTimes.push(t0)
  const start = Math.floor(t0 * SR)
  const len = Math.floor(0.45 * SR)
  let phase = 0
  for (let k = 0; k < len; k++) {
    const t = k / SR
    const f = 45 + 110 * Math.exp(-t / 0.035)
    phase += (2 * Math.PI * f) / SR
    const env = Math.exp(-t / 0.16)
    const click = k < 60 ? noise() * 0.25 * (1 - k / 60) : 0
    write('dry', start + k, (Math.sin(phase) * env + click) * gain, 0, 0)
  }
}

function clap(t0: number, gain: number) {
  const start = Math.floor(t0 * SR)
  const len = Math.floor(0.3 * SR)
  let low = 0
  let band = 0
  const fc = 2 * Math.sin((Math.PI * 1600) / SR)
  for (let k = 0; k < len; k++) {
    const t = k / SR
    const burst =
      t < 0.03
        ? Math.floor(t / 0.01) % 2 === 0
          ? 1
          : 0.5
        : Math.exp(-(t - 0.03) / 0.09)
    const n = noise()
    low += fc * band
    const high = n - low - 0.9 * band
    band += fc * high
    write('dry', start + k, band * burst * gain, 0.1, 0.45)
  }
}

function hat(t0: number, gain: number, pan: number, decay = 0.035) {
  const start = Math.floor(t0 * SR)
  const len = Math.floor(decay * 6 * SR)
  let prev = 0
  for (let k = 0; k < len; k++) {
    const t = k / SR
    const n = noise()
    const hp = n - prev
    prev = n
    write('dry', start + k, hp * Math.exp(-t / decay) * gain, pan, 0.1)
  }
}

/** Band-passed noise sweeping up then down, peaking at `peak` seconds. */
function whoosh(peak: number, gain: number, length = 0.55) {
  const t0 = peak - length * 0.6
  const start = Math.floor(t0 * SR)
  const len = Math.floor(length * SR)
  let low = 0
  let band = 0
  for (let k = 0; k < len; k++) {
    const x = k / len
    const env = x < 0.6 ? (x / 0.6) ** 2 : Math.exp(-(x - 0.6) / 0.12)
    const cutoff = 300 + 3200 * Math.sin(Math.PI * Math.min(1, x * 1.1))
    const fc = 2 * Math.sin((Math.PI * cutoff) / SR)
    const n = noise()
    low += fc * band
    const high = n - low - 0.7 * band
    band += fc * high
    write(
      'dry',
      start + k,
      band * env * gain,
      Math.sin(x * Math.PI * 2) * 0.5,
      0.4,
    )
  }
}

function riser(t0: number, dur: number, gain: number) {
  const start = Math.floor(t0 * SR)
  const len = Math.floor(dur * SR)
  let low = 0
  let band = 0
  let phase = 0
  for (let k = 0; k < len; k++) {
    const x = k / len
    const cutoff = 200 + 5000 * x * x
    const fc = 2 * Math.sin((Math.PI * Math.min(cutoff, 8000)) / SR)
    const n = noise()
    low += fc * band
    const high = n - low - 0.6 * band
    band += fc * high
    phase += (2 * Math.PI * (180 + 600 * x * x)) / SR
    const v = (band * 0.8 + Math.sin(phase) * 0.15) * x * x
    write('dry', start + k, v * gain, 0, 0.5)
  }
}

function impact(t0: number, gain: number) {
  const start = Math.floor(t0 * SR)
  const len = Math.floor(2.5 * SR)
  let phase = 0
  for (let k = 0; k < len; k++) {
    const t = k / SR
    const f = 30 + 50 * Math.exp(-t / 0.25)
    phase += (2 * Math.PI * f) / SR
    const boom = Math.sin(phase) * Math.exp(-t / 0.7)
    const crash = noise() * Math.exp(-t / 0.5) * 0.35
    write('dry', start + k, (boom + crash) * gain, 0, 0.6)
  }
}

function click(t0: number, gain: number) {
  const start = Math.floor(t0 * SR)
  const len = Math.floor(0.03 * SR)
  for (let k = 0; k < len; k++) {
    const t = k / SR
    const v =
      (Math.sin(2 * Math.PI * 2400 * t) * 0.6 + noise() * 0.4) *
      Math.exp(-t / 0.006)
    write('dry', start + k, v * gain, 0.2, 0.15)
  }
}

function chime(t0: number, gain: number) {
  for (const [note, delay] of [
    [88, 0],
    [95, 0.09],
  ] as const) {
    const start = Math.floor((t0 + delay) * SR)
    const len = Math.floor(1.4 * SR)
    const f = midi(note)
    for (let k = 0; k < len; k++) {
      const t = k / SR
      const v =
        (Math.sin(2 * Math.PI * f * t) +
          0.3 * Math.sin(2 * Math.PI * f * 2.76 * t)) *
        Math.exp(-t / 0.35)
      write('dry', start + k, v * gain, 0.3, 0.5)
    }
  }
}

/* -------------------------------------------------------------- arrangement */

const totalBeats = Math.floor(ROO_TOTAL_FRAMES / BEAT)
const logoFrom = sceneFrom('logo') ?? 0
const revealBeat = Math.round(logoFrom / BEAT) + 2
const privateFrom = sceneFrom('onDevice')
const outroFrom = sceneFrom('outro') ?? ROO_TOTAL_FRAMES
const breathStart =
  privateFrom === null ? totalBeats : Math.round(privateFrom / BEAT)
const breathEnd = Math.round((sceneFrom('agents') ?? outroFrom) / BEAT)
const outroBeat = Math.round(outroFrom / BEAT)
const endChordBeat = outroBeat + 4

// Act 1: A minor (Am F C G); after the reveal: C major (C G Am F).
const INTRO = [
  { pad: [57, 60, 64, 69], bass: 45 },
  { pad: [53, 57, 60, 65], bass: 41 },
  { pad: [55, 60, 64, 67], bass: 48 },
  { pad: [55, 59, 62, 67], bass: 43 },
]
const MAIN = [
  { pad: [60, 64, 67, 74], bass: 48 },
  { pad: [59, 62, 67, 74], bass: 43 },
  { pad: [57, 60, 64, 71], bass: 45 },
  { pad: [57, 60, 65, 72], bass: 41 },
]
const ARP = [0, 1, 2, 3, 2, 1, 3, 2]

const sec = (beat: number) => beat * BEAT_SEC

for (let bar = 0; bar * 4 < totalBeats; bar++) {
  const beat0 = bar * 4
  const intro = beat0 < revealBeat
  const chord = (intro ? INTRO : MAIN)[bar % 4]
  const inBreath = beat0 >= breathStart && beat0 < breathEnd
  const ending = beat0 >= endChordBeat
  if (ending) break
  // pad
  const padCut = intro ? 700 + Math.min(bar, 8) * 60 : inBreath ? 650 : 1400
  for (const n of chord.pad)
    pad(sec(beat0), 4 * BEAT_SEC, n, intro ? 0.05 : 0.045, padCut)
  // bass
  if (intro) {
    if (bar >= 2) {
      bass(sec(beat0), 2 * BEAT_SEC * 0.95, chord.bass - 12, 0.2)
      bass(sec(beat0 + 2), 2 * BEAT_SEC * 0.95, chord.bass - 12, 0.2)
    }
  } else if (!inBreath) {
    for (let e = 0; e < 8; e++) {
      const n = chord.bass - 12 + (e % 4 === 3 ? 12 : 0)
      bass(sec(beat0 + e / 2), BEAT_SEC * 0.42, n, 0.26)
    }
  } else {
    bass(sec(beat0), 4 * BEAT_SEC * 0.95, chord.bass - 12, 0.22)
  }
  // arpeggio
  const steps = intro ? 8 : inBreath ? 8 : 16
  for (let s = 0; s < steps; s++) {
    if (intro && bar < 1) break
    const n = chord.pad[ARP[s % ARP.length]] + 12
    const t = sec(beat0 + (s * 4) / steps)
    pluck(
      t,
      n,
      intro ? 0.07 : 0.06,
      s % 2 === 0 ? -0.35 : 0.35,
      intro ? 0.35 : 0.22,
    )
  }
  // drums
  for (let b = 0; b < 4; b++) {
    const beat = beat0 + b
    if (intro) {
      if (bar >= 4 && (b === 0 || b === 2) && beat < revealBeat - 2)
        kick(sec(beat), 0.55)
      if (bar >= 6 && beat < revealBeat - 2)
        for (let h = 0; h < 2; h++) hat(sec(beat + h / 2 + 0.5), 0.05, 0.3)
    } else if (inBreath) {
      if (b === 0) kick(sec(beat), 0.5)
      hat(sec(beat + 0.5), 0.04, -0.3)
    } else {
      kick(sec(beat), 0.8)
      if (b === 1 || b === 3) clap(sec(beat), 0.32)
      for (let h = 0; h < 4; h++)
        hat(sec(beat + h / 4), h === 2 ? 0.09 : 0.045, h % 2 ? 0.35 : -0.35)
    }
  }
}

// Riser into the logo, then the hit and a bright stab.
riser(sec(revealBeat - 8), 8 * BEAT_SEC, 0.35)
impact(sec(revealBeat), 0.9)
for (const n of [72, 76, 79, 86]) pluck(sec(revealBeat), n, 0.12, 0, 0.9)

// Final chord under the download card, ringing out.
for (const n of [48, 55, 60, 64, 67, 74])
  pad(sec(endChordBeat), 5, n, 0.05, 1200)
bass(sec(endChordBeat), 3, 36, 0.25)
kick(sec(endChordBeat), 0.8)
for (const n of [72, 79, 84, 88]) pluck(sec(endChordBeat), n, 0.08, 0, 1.4)

// Sound effects from the timeline.
for (const [index, scene] of PLACED_SCENES.entries()) {
  if (index > 0) whoosh(frameToSec(scene.from + 2), 0.22)
  for (const f of scene.cues?.click ?? [])
    click(frameToSec(scene.from + f), 0.3)
  for (const f of scene.cues?.chime ?? [])
    chime(frameToSec(scene.from + f), 0.12)
  for (const f of scene.cues?.impact ?? [])
    if (scene.id !== 'logo') impact(frameToSec(scene.from + f), 0.5)
  for (const [a, b] of scene.cues?.typing ?? []) {
    for (let f = a; f < b; f += 2.2) {
      const jitter = (noise() + 1) * 0.4
      click(frameToSec(scene.from + f + jitter), 0.07)
    }
  }
}

/* ---------------------------------------------------------------- mix down */

// Kick sidechain on the pad/bass bus.
const pump = new Float32Array(TOTAL).fill(1)
for (const t of kickTimes) {
  const start = Math.floor(t * SR)
  const len = Math.floor(0.3 * SR)
  for (let k = 0; k < len && start + k < TOTAL; k++) {
    const d = 1 - 0.45 * Math.exp(-(k / SR) / 0.09)
    pump[start + k] = Math.min(pump[start + k], d)
  }
}

// Small Schroeder reverb on the send.
function reverb(input: Float32Array, offset: number): Float32Array {
  const out = new Float32Array(TOTAL)
  const combs = [1557, 1617, 1491, 1422].map((d) => d + offset)
  const allpasses = [225, 556].map((d) => d + offset)
  for (const d of combs) {
    const buf = new Float32Array(d)
    let idx = 0
    let filt = 0
    for (let i = 0; i < TOTAL; i++) {
      const y = buf[idx]
      filt = y * 0.7 + filt * 0.3
      buf[idx] = input[i] + filt * 0.82
      out[i] += y * 0.25
      idx = (idx + 1) % d
    }
  }
  for (const d of allpasses) {
    const buf = new Float32Array(d)
    let idx = 0
    for (let i = 0; i < TOTAL; i++) {
      const b = buf[idx]
      const y = -out[i] + b
      buf[idx] = out[i] + b * 0.5
      out[i] = y
      idx = (idx + 1) % d
    }
  }
  return out
}

const wetL = reverb(verbIn, 0)
const wetR = reverb(verbIn, 23)

const L = new Float32Array(TOTAL)
const R = new Float32Array(TOTAL)
let hpL = 0
let hpR = 0
let lastL = 0
let lastR = 0
for (let i = 0; i < TOTAL; i++) {
  const l = dryL[i] + pumpL[i] * pump[i] + wetL[i] * 0.3
  const r = dryR[i] + pumpR[i] * pump[i] + wetR[i] * 0.3
  // DC / rumble high-pass (~25 Hz)
  hpL = 0.9965 * (hpL + l - lastL)
  hpR = 0.9965 * (hpR + r - lastR)
  lastL = l
  lastR = r
  L[i] = Math.tanh(hpL * 1.1)
  R[i] = Math.tanh(hpR * 1.1)
}

// Fade the tail into the outro's fade to black.
const fadeLen = Math.floor(1.0 * SR)
for (let k = 0; k < fadeLen; k++) {
  const g = 1 - k / fadeLen
  L[TOTAL - fadeLen + k] *= g
  R[TOTAL - fadeLen + k] *= g
}

/* ------------------------------------------------------------- loudness */

/** K-weighting (BS.1770, 48 kHz): high shelf, then RLB high-pass. */
function kWeight(x: Float32Array): Float32Array {
  const stages = [
    {
      b: [1.53512485958697, -2.69169618940638, 1.19839281085285],
      a: [-1.69065929318241, 0.73248077421585],
    },
    { b: [1, -2, 1], a: [-1.99004745483398, 0.99007225036621] },
  ]
  let input = x
  for (const { b, a } of stages) {
    const out = new Float32Array(input.length)
    let x1 = 0
    let x2 = 0
    let y1 = 0
    let y2 = 0
    for (let i = 0; i < input.length; i++) {
      const y = b[0] * input[i] + b[1] * x1 + b[2] * x2 - a[0] * y1 - a[1] * y2
      x2 = x1
      x1 = input[i]
      y2 = y1
      y1 = y
      out[i] = y
    }
    input = out
  }
  return input
}

/** Integrated loudness in LUFS of a stereo pair (400 ms blocks, gated). */
function integratedLufs(l: Float32Array, r: Float32Array): number {
  const kl = kWeight(l)
  const kr = kWeight(r)
  const block = Math.round(0.4 * SR)
  const hop = Math.round(0.1 * SR)
  const powers: number[] = []
  for (let s0 = 0; s0 + block <= kl.length; s0 += hop) {
    let sum = 0
    for (let i = s0; i < s0 + block; i++) sum += kl[i] * kl[i] + kr[i] * kr[i]
    powers.push(sum / block)
  }
  const lufs = (p: number) => -0.691 + 10 * Math.log10(p)
  const loud = powers.filter((p) => lufs(p) > -70)
  const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length
  const relative = lufs(mean(loud)) - 10
  return lufs(mean(loud.filter((p) => lufs(p) > relative)))
}

/** K-weighted loudness of a mono signal over the marked samples only. */
function regionLoudness(x: Float32Array, mask: Uint8Array): number {
  const k = kWeight(x)
  let sum = 0
  let n = 0
  for (let i = 0; i < k.length; i++)
    if (mask[i]) {
      sum += k[i] * k[i]
      n++
    }
  return -0.691 + 10 * Math.log10((2 * sum) / Math.max(1, n))
}

/* ------------------------------------------------------------ narration */

function readMonoWav(path: string): Float32Array {
  const buf = readFileSync(path)
  let offset = 12
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4)
    const size = buf.readUInt32LE(offset + 4)
    if (id === 'data') {
      const out = new Float32Array(size / 2)
      for (let i = 0; i < out.length; i++)
        out[i] = buf.readInt16LE(offset + 8 + i * 2) / 32768
      return out
    }
    offset += 8 + size + (size % 2)
  }
  throw new Error(`${path}: no data chunk`)
}

const voice = new Float32Array(TOTAL)
const voiceMask = new Uint8Array(TOTAL)
const placed: { from: number; to: number; text: string }[] = []
// Until a voice is chosen (NARRATION_VOICE) the soundtrack is music only.
const narrated = NARRATION_VOICE !== null
for (const scene of narrated ? PLACED_SCENES : []) {
  if (!scene.voice) continue
  const path = join(PUBLIC, 'voice', `${scene.id}.wav`)
  const clip = NARRATION_CLIPS[scene.id]
  if (
    !existsSync(path) ||
    !clip ||
    clip.text !== scene.voice.text ||
    CLIPS_VOICE !== NARRATION_VOICE
  )
    throw new Error(
      `narration for "${scene.id}" is missing or stale: run bun scripts/voice-roo-narration.ts`,
    )
  const raw = readMonoWav(path)
  // High-pass (~90 Hz) to keep the voice clear of the kick and bass, then
  // level every line to the same RMS.
  const hp = new Float32Array(raw.length)
  let prevIn = 0
  let prevOut = 0
  const alpha = 1 / (1 + (2 * Math.PI * 90) / SR)
  for (let i = 0; i < raw.length; i++) {
    prevOut = alpha * (prevOut + raw[i] - prevIn)
    prevIn = raw[i]
    hp[i] = prevOut
  }
  let sq = 0
  for (const v of hp) sq += v * v
  const clipGain = 10 ** (-20 / 20) / Math.sqrt(sq / hp.length)
  const start = Math.round((scene.voice.from / FPS) * SR)
  for (let i = 0; i < hp.length && start + i < TOTAL; i++) {
    voice[start + i] += hp[i] * clipGain
    voiceMask[start + i] = 1
  }
  placed.push({
    from: scene.voice.from / FPS,
    to: (start + hp.length) / SR,
    text: scene.voice.text,
  })
}

/* --------------------------------------------------------------- ducking */

// Music level before ducking: peak-normalise the bed so its level is the
// same whatever the arrangement.
let musicPeak = 0
for (let i = 0; i < TOTAL; i++)
  musicPeak = Math.max(musicPeak, Math.abs(L[i]), Math.abs(R[i]))
for (let i = 0; i < TOTAL; i++) {
  L[i] /= musicPeak
  R[i] /= musicPeak
}

const musicMono = new Float32Array(TOTAL)
for (let i = 0; i < TOTAL; i++) musicMono[i] = (L[i] + R[i]) / 2
const voiceLoud = narrated ? regionLoudness(voice, voiceMask) : 0
const musicLoud = narrated ? regionLoudness(musicMono, voiceMask) : 0
// The bed sits MUSIC_BED_DB under the voice between lines and ducks the
// rest of the way (to MUSIC_UNDER_VOICE_DB under) while a line plays, so
// the music never jumps up much between lines.
const bedDb = narrated ? voiceLoud - MUSIC_BED_DB - musicLoud : 0
const duckDb = narrated ? MUSIC_BED_DB - MUSIC_UNDER_VOICE_DB : 0
const bed = 10 ** (bedDb / 20)
const duck = 10 ** (duckDb / 20)

// Duck envelope: falls 150 ms before each line, recovers over 400 ms after.
const env = new Float32Array(TOTAL)
const lead = Math.round(0.15 * SR)
const hold = Math.round(0.2 * SR)
for (let i = 0; i < TOTAL; i++)
  if (voiceMask[i])
    for (let k = Math.max(0, i - lead); k <= Math.min(TOTAL - 1, i + hold); k++)
      env[k] = 1
const attack = Math.exp(-1 / (0.08 * SR))
const release = Math.exp(-1 / (0.4 * SR))
let level = 0
const smooth = new Float32Array(TOTAL)
for (let i = TOTAL - 1; i >= 0; i--) {
  // Backwards pass so the dip starts ahead of the line (look-ahead).
  level =
    env[i] > level
      ? env[i] + (level - env[i]) * attack
      : env[i] + (level - env[i]) * release
  smooth[i] = level
}
level = 0
for (let i = 0; i < TOTAL; i++) {
  level =
    smooth[i] > level
      ? smooth[i] + (level - smooth[i]) * attack
      : smooth[i] + (level - smooth[i]) * release
  const g = bed * (1 - (1 - duck) * level)
  L[i] = L[i] * g + voice[i]
  R[i] = R[i] * g + voice[i]
}

/* ------------------------------------------------------- level and limit */

function limit(gain: number): { l: Float32Array; r: Float32Array } {
  const l = new Float32Array(TOTAL)
  const r = new Float32Array(TOTAL)
  const look = Math.round(0.003 * SR)
  const rel = Math.exp(-1 / (0.08 * SR))
  // Required gain at each sample, then the minimum over the look-ahead window.
  const need = new Float32Array(TOTAL)
  for (let i = 0; i < TOTAL; i++) {
    const p = Math.max(Math.abs(L[i]), Math.abs(R[i])) * gain
    need[i] = p > PEAK_CEILING ? PEAK_CEILING / p : 1
  }
  let g = 1
  for (let i = 0; i < TOTAL; i++) {
    let target = 1
    for (let k = i; k < Math.min(TOTAL, i + look); k++)
      target = Math.min(target, need[k])
    g = target < g ? target : target + (g - target) * rel
    const gi = Math.min(g, need[i])
    l[i] = L[i] * gain * gi
    r[i] = R[i] * gain * gi
  }
  return { l, r }
}

let gain = 10 ** ((TARGET_LUFS - integratedLufs(L, R)) / 20)
let out = limit(gain)
for (let pass = 0; pass < 3; pass++) {
  const measured = integratedLufs(out.l, out.r)
  if (Math.abs(measured - TARGET_LUFS) < 0.1) break
  gain *= 10 ** ((TARGET_LUFS - measured) / 20)
  out = limit(gain)
}
const finalLufs = integratedLufs(out.l, out.r)
let peak = 0
for (let i = 0; i < TOTAL; i++)
  peak = Math.max(peak, Math.abs(out.l[i]), Math.abs(out.r[i]))

/* ------------------------------------------------------------------- write */

const data = Buffer.alloc(TOTAL * 4)
for (let i = 0; i < TOTAL; i++) {
  data.writeInt16LE(
    Math.round(Math.max(-1, Math.min(1, out.l[i])) * 32767),
    i * 4,
  )
  data.writeInt16LE(
    Math.round(Math.max(-1, Math.min(1, out.r[i])) * 32767),
    i * 4 + 2,
  )
}
const header = Buffer.alloc(44)
header.write('RIFF', 0)
header.writeUInt32LE(36 + data.length, 4)
header.write('WAVE', 8)
header.write('fmt ', 12)
header.writeUInt32LE(16, 16)
header.writeUInt16LE(1, 20)
header.writeUInt16LE(2, 22)
header.writeUInt32LE(SR, 24)
header.writeUInt32LE(SR * 4, 28)
header.writeUInt16LE(4, 32)
header.writeUInt16LE(16, 34)
header.write('data', 36)
header.writeUInt32LE(data.length, 40)
mkdirSync(dirname(OUT), { recursive: true })
await Bun.write(OUT, Buffer.concat([header, data]))

const stamp = (t: number) => {
  const ms = Math.round(t * 1000)
  const m = Math.floor(ms / 60000)
  const sec = Math.floor((ms % 60000) / 1000)
  return `00:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`
}
if (narrated)
  writeFileSync(
    CAPTIONS,
    `WEBVTT\n\n${placed
      .map(
        (cue, i) =>
          `${i + 1}\n${stamp(cue.from)} --> ${stamp(Math.min(cue.to + 0.3, ROO_TOTAL_FRAMES / FPS))}\n${cue.text}\n`,
      )
      .join('\n')}`,
  )

const voiceReport = narrated
  ? `voice ${voiceLoud.toFixed(1)} LUFS, music under it ${(musicLoud + bedDb + duckDb).toFixed(1)} LUFS (bed ${bedDb.toFixed(1)} dB, ducked ${duckDb.toFixed(1)} dB); ${placed.length} lines`
  : 'music only (no narration voice chosen)'
console.log(
  `wrote ${OUT}: ${(TOTAL / SR).toFixed(2)} s, ${finalLufs.toFixed(1)} LUFS integrated, peak ${(20 * Math.log10(peak)).toFixed(1)} dBFS; ${voiceReport}; reveal at beat ${revealBeat}`,
)
if (narrated) console.log(`wrote ${CAPTIONS}`)
