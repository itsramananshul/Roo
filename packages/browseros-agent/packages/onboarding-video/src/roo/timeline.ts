/**
 * @license
 * Copyright 2026 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Scene order and timing for the RooLaunch composition. Plain data with no
 * React, so scripts/synth-roo-soundtrack.ts can read the same timeline and
 * land its whooshes and clicks on the cuts.
 *
 * Everything is counted in beats of the soundtrack (112.5 bpm = 16 frames
 * per beat at 30 fps), so every cut lands on a beat. Each scene overlaps the
 * next by OVERLAP frames for the blur-dissolve between them.
 *
 * Feature scenes carry a `gate`. A gate is true only when the feature is in
 * the code at render time (see FEATURE_GATES); a false gate drops the scene
 * and everything after it moves up, still on the beat grid.
 *
 * Each scene is at least as long as its design (`beats`) and long enough for
 * its narration line (./narration.ts, lengths measured by
 * scripts/voice-roo-narration.ts into ./narrationTiming.ts), rounded up to
 * whole beats.
 */

import { NARRATION, VOICE_LEAD, VOICE_TAIL } from './narration'
import { NARRATION_CLIPS } from './narrationTiming'

export const FPS = 30
export const BPM = 112.5
export const BEAT = 16
export const OVERLAP = 10

export type Backdrop = 'night' | 'dark' | 'light' | 'grid'

export type SceneId =
  | 'tabs'
  | 'repeat'
  | 'todo'
  | 'logo'
  | 'pillars'
  | 'prompt'
  | 'agentRun'
  | 'oneChat'
  | 'anyAgent'
  | 'readsAnything'
  | 'realWork'
  | 'steer'
  | 'playbooks'
  | 'schedules'
  | 'memory'
  | 'voice'
  | 'popups'
  | 'recall'
  | 'private'
  | 'agents'
  | 'outro'

export interface SoundCues {
  /** UI clicks, in frames from the scene start. */
  click?: readonly number[]
  /** Big hits (logo reveal). */
  impact?: readonly number[]
  /** Soft notification chime. */
  chime?: readonly number[]
  /** Key ticks while text types in: [startFrame, endFrame]. */
  typing?: readonly (readonly [number, number])[]
}

export type FeatureGate =
  | 'recall'
  | 'siteCrawl'
  | 'formFromCv'
  | 'onDeviceVoice'
  | 'signedUpdates'
  | 'phoneTakeover'

/**
 * Whether each still-landing feature exists in the code, checked against the
 * tree at the last render (see README, "Feature check"). signedUpdates stays
 * false because updates are SHA-256 verified, not signed; phoneTakeover stays
 * false because the paired phone can watch and chat but not click. Flip one
 * only after the feature has shipped; its scene or line then appears.
 */
export const FEATURE_GATES: Record<FeatureGate, boolean> = {
  recall: true,
  siteCrawl: true,
  formFromCv: true,
  onDeviceVoice: true,
  signedUpdates: false,
  phoneTakeover: false,
}

export interface SceneSpec {
  id: SceneId
  beats: number
  backdrop: Backdrop
  cues?: SoundCues
  gate?: FeatureGate
  /** Frames into the scene before its backdrop starts to fade in. */
  backdropAt?: number
}

const ALL_SCENES: readonly SceneSpec[] = [
  // Act 1: the problem. Tabs pile up, the same copy and paste all day, a
  // to-do list that outgrows the day.
  {
    id: 'tabs',
    beats: 7,
    backdrop: 'night',
    cues: { click: [14, 24, 32, 39, 45, 50, 54, 58, 61, 64, 67, 70] },
  },
  {
    id: 'repeat',
    beats: 8,
    backdrop: 'night',
    cues: { click: [20, 36, 58, 72, 92, 104] },
  },
  { id: 'todo', beats: 6, backdrop: 'night' },
  // Act 2: the reveal (the dark splits open on the beat).
  {
    id: 'logo',
    beats: 6,
    backdrop: 'light',
    backdropAt: 14,
    cues: { impact: [32] },
  },
  { id: 'pillars', beats: 10, backdrop: 'light', cues: { click: [118] } },
  {
    id: 'prompt',
    beats: 6,
    backdrop: 'light',
    cues: { typing: [[8, 74]], click: [82] },
  },
  { id: 'agentRun', beats: 7, backdrop: 'light' },
  // Act 3: what Roo does now.
  {
    id: 'oneChat',
    beats: 8,
    backdrop: 'light',
    cues: { typing: [[66, 90]] },
  },
  { id: 'anyAgent', beats: 8, backdrop: 'light', cues: { click: [16, 66] } },
  { id: 'readsAnything', beats: 7, backdrop: 'light' },
  { id: 'realWork', beats: 8, backdrop: 'light' },
  {
    id: 'steer',
    beats: 8,
    backdrop: 'light',
    cues: { typing: [[34, 58]], click: [62] },
  },
  { id: 'playbooks', beats: 9, backdrop: 'light', cues: { click: [24] } },
  { id: 'schedules', beats: 8, backdrop: 'light', cues: { chime: [74] } },
  {
    id: 'memory',
    beats: 7,
    backdrop: 'light',
    cues: { typing: [[50, 72]] },
  },
  { id: 'voice', beats: 6, backdrop: 'light' },
  { id: 'popups', beats: 8, backdrop: 'light', cues: { chime: [84] } },
  {
    id: 'recall',
    beats: 7,
    backdrop: 'light',
    gate: 'recall',
    cues: { click: [18] },
  },
  // Act 4: the promise and the close.
  { id: 'private', beats: 10, backdrop: 'dark' },
  { id: 'agents', beats: 6, backdrop: 'dark' },
  { id: 'outro', beats: 12, backdrop: 'grid', cues: { impact: [0] } },
]

export const SCENES: readonly SceneSpec[] = ALL_SCENES.filter(
  (scene) => !scene.gate || FEATURE_GATES[scene.gate],
)

export interface PlacedVoice {
  text: string
  /** First frame of the spoken line, from the start of the video. */
  from: number
  /** Frames the line lasts. */
  frames: number
}

export interface PlacedScene extends SceneSpec {
  /** First frame of the scene. */
  from: number
  /** Frames the scene owns before the next one starts. */
  duration: number
  /** Frames the scene is on screen, including the overlap into the next. */
  span: number
  voice?: PlacedVoice
}

/** Spoken length of a scene's line; estimated if the clips are stale. */
function voiceFrames(id: SceneId): number {
  const line = NARRATION[id]
  if (!line) return 0
  const clip = NARRATION_CLIPS[id]
  if (clip && clip.text === line.text) return clip.frames
  return Math.ceil(line.text.split(/\s+/).length * 0.36 * FPS)
}

export const PLACED_SCENES: readonly PlacedScene[] = (() => {
  let from = 0
  return SCENES.map((scene, index) => {
    const line = NARRATION[scene.id]
    const at = line?.at ?? VOICE_LEAD
    const frames = voiceFrames(scene.id)
    const needed = line ? at + frames + VOICE_TAIL : 0
    const beats = Math.max(scene.beats, Math.ceil(needed / BEAT))
    const duration = beats * BEAT
    const isLast = index === SCENES.length - 1
    const placed: PlacedScene = {
      ...scene,
      beats,
      from,
      duration,
      span: isLast ? duration : duration + OVERLAP,
      voice: line ? { text: line.text, from: from + at, frames } : undefined,
    }
    from += duration
    return placed
  })
})()

export const ROO_TOTAL_FRAMES = PLACED_SCENES.reduce(
  (sum, scene) => sum + scene.duration,
  0,
)

export function sceneById(id: SceneId): PlacedScene | undefined {
  return PLACED_SCENES.find((scene) => scene.id === id)
}
