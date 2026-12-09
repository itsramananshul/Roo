/**
 * @license
 * Copyright 2026 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Remotion Studio + CLI entry. Registers RooLaunch (Roo's launch video,
 * 1920x1080 / 30fps, see src/roo/). The render scripts are in package.json.
 */

import { Composition } from 'remotion'
import { RooLaunch } from './roo/RooLaunch'
import { HEIGHT, WIDTH } from './roo/theme'
import { FPS, ROO_TOTAL_FRAMES } from './roo/timeline'

export function RemotionRoot() {
  return (
    <Composition
      id="RooLaunch"
      component={RooLaunch}
      durationInFrames={ROO_TOTAL_FRAMES}
      fps={FPS}
      width={WIDTH}
      height={HEIGHT}
      defaultProps={{ withAudio: true }}
    />
  )
}
