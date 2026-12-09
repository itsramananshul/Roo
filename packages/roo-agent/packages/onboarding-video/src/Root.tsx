/**
 * @license
 * Copyright 2026 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Remotion Studio + CLI entry. Registers the FirstRunDemo
 * composition at 1600x900 / 30fps / 20s, and RooLaunch (Roo's launch
 * video, 1920x1080 / 30fps, see src/roo/) for offline rendering only.
 *
 * Render to WebM (VP9) locally with:
 *   bunx remotion render src/Root.tsx FirstRunDemo out/first-run-demo.mp4
 *
 * Render a still for the poster with:
 *   bunx remotion still src/Root.tsx FirstRunDemo out/first-run-demo-poster.png --frame 0
 */

import { Composition } from 'remotion'
import { FirstRunDemo } from './FirstRunDemo'
import { RooLaunch } from './roo/RooLaunch'
import { HEIGHT as ROO_HEIGHT, WIDTH as ROO_WIDTH } from './roo/theme'
import { FPS as ROO_FPS, ROO_TOTAL_FRAMES } from './roo/timeline'
import { FPS, TOTAL_FRAMES } from './timing'

const WIDTH = 1600
const HEIGHT = 900

export function RemotionRoot() {
  return (
    <>
      <Composition
        id="FirstRunDemo"
        component={FirstRunDemo}
        durationInFrames={TOTAL_FRAMES}
        fps={FPS}
        width={WIDTH}
        height={HEIGHT}
      />
      <Composition
        id="RooLaunch"
        component={RooLaunch}
        durationInFrames={ROO_TOTAL_FRAMES}
        fps={ROO_FPS}
        width={ROO_WIDTH}
        height={ROO_HEIGHT}
        defaultProps={{ withAudio: true }}
      />
    </>
  )
}
