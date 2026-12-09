/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Frame-driven motion helpers for RooLaunch. Everything is a pure function
 * of the frame number, as Remotion requires.
 */

import type { CSSProperties } from 'react'
import { Easing, interpolate, spring } from 'remotion'
import { FPS } from './timeline'

export const easeOut = Easing.bezier(0.16, 1, 0.3, 1)
export const easeInOut = Easing.bezier(0.65, 0, 0.35, 1)

/** 0..1 (or from..to) between two frames, clamped, eased out. */
export function ramp(
  frame: number,
  start: number,
  end: number,
  from = 0,
  to = 1,
  easing: (t: number) => number = easeOut,
): number {
  return interpolate(frame, [start, end], [from, to], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
    easing,
  })
}

/** A springy 0..1 that starts at `start`. Overshoots a little. */
export function pop(frame: number, start: number, stiffness = 170): number {
  return spring({
    frame: frame - start,
    fps: FPS,
    config: { damping: 13, stiffness, mass: 0.8 },
  })
}

/** A settled 0..1 spring with no overshoot. */
export function settle(frame: number, start: number): number {
  return spring({
    frame: frame - start,
    fps: FPS,
    config: { damping: 200, stiffness: 120 },
  })
}

/** Blur-and-rise entrance, the launch video's signature text reveal. */
export function blurIn(
  frame: number,
  start: number,
  duration = 14,
  rise = 18,
): CSSProperties {
  const t = ramp(frame, start, start + duration)
  return {
    opacity: t,
    filter: t < 1 ? `blur(${(1 - t) * 10}px)` : undefined,
    translate: `0 ${(1 - t) * rise}px`,
  }
}

/** Text typed in from `start` at `perFrame` characters each frame. */
export function typed(
  text: string,
  frame: number,
  start: number,
  perFrame = 0.9,
): string {
  const count = Math.max(0, Math.floor((frame - start) * perFrame))
  return text.slice(0, count)
}

export interface Waypoint {
  f: number
  x: number
  y: number
}

/** Position along waypoints, eased in and out between each pair. */
export function along(
  frame: number,
  points: readonly Waypoint[],
): { x: number; y: number } {
  if (frame <= points[0].f) return { x: points[0].x, y: points[0].y }
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]
    const b = points[i]
    if (frame <= b.f) {
      const t = easeInOut((frame - a.f) / Math.max(1, b.f - a.f))
      return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }
    }
  }
  const last = points[points.length - 1]
  return { x: last.x, y: last.y }
}

/** Seeded pseudo-random in 0..1, stable across renders. */
export function seeded(seed: number): number {
  const x = Math.sin(seed * 12.9898 + 78.233) * 43758.5453
  return x - Math.floor(x)
}
