/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * RooLaunch: Roo's launch video, laid out at 1920x1080, 30 fps (drafts
 * render at 720p or 1080p; --scale=2 gives a native 4K master). It follows
 * the Roo launch video shot for shot through the reveal, restyled for
 * Roo, then adds Roo's features, with a voiceover from ./narration.ts. Scene order and timing live in
 * ./timeline.ts; the soundtrack is synthesised by
 * scripts/synth-roo-soundtrack.ts from that same timeline.
 */

import type { FC } from 'react'
import { AbsoluteFill, Audio, Sequence, staticFile } from 'remotion'
import { Backdrops, SceneShell } from './components/stage'
import {
  SceneApps,
  SceneChaos,
  SceneDayRuns,
  SceneHours,
  SceneQuestion,
  SceneTabs,
} from './scenes/Act1'
import {
  SceneAgentRun,
  SceneLogo,
  ScenePillars,
  ScenePrompt,
} from './scenes/Act2'
import {
  SceneMemory,
  ScenePlaybooks,
  ScenePopups,
  SceneRecall,
  SceneSchedules,
  SceneVoice,
} from './scenes/Act3Life'
import {
  SceneAnyAgent,
  SceneOneChat,
  SceneReadsAnything,
  SceneRealWork,
  SceneSteer,
} from './scenes/Act3Work'
import {
  SceneAgents,
  SceneOnDevice,
  SceneOutro,
  SceneUpdates,
} from './scenes/Act4'
import { PLACED_SCENES, type SceneId } from './timeline'

const SCENE_COMPONENTS: Record<SceneId, FC> = {
  question: SceneQuestion,
  apps: SceneApps,
  dayRuns: SceneDayRuns,
  tabs: SceneTabs,
  chaos: SceneChaos,
  hours: SceneHours,
  logo: SceneLogo,
  pillars: ScenePillars,
  prompt: ScenePrompt,
  agentRun: SceneAgentRun,
  oneChat: SceneOneChat,
  anyAgent: SceneAnyAgent,
  readsAnything: SceneReadsAnything,
  realWork: SceneRealWork,
  steer: SceneSteer,
  playbooks: ScenePlaybooks,
  schedules: SceneSchedules,
  memory: SceneMemory,
  voice: SceneVoice,
  popups: ScenePopups,
  recall: SceneRecall,
  onDevice: SceneOnDevice,
  updates: SceneUpdates,
  agents: SceneAgents,
  outro: SceneOutro,
}

export interface RooLaunchProps {
  /**
   * Play the soundtrack: synthesised music plus the narration, mixed by
   * scripts/synth-roo-soundtrack.ts into public/roo-launch/soundtrack.wav.
   */
  withAudio?: boolean
}

export const RooLaunch: FC<RooLaunchProps> = ({ withAudio = true }) => (
  <AbsoluteFill style={{ background: '#1f2833' }}>
    <Backdrops />
    {PLACED_SCENES.map((scene, index) => {
      const Scene = SCENE_COMPONENTS[scene.id]
      return (
        <Sequence
          key={scene.id}
          from={scene.from}
          durationInFrames={scene.span}
          name={scene.id}
        >
          <SceneShell
            span={scene.span}
            isFirst={index === 0}
            isLast={index === PLACED_SCENES.length - 1}
          >
            <Scene />
          </SceneShell>
        </Sequence>
      )
    })}
    {withAudio ? <Audio src={staticFile('roo-launch/soundtrack.wav')} /> : null}
  </AbsoluteFill>
)
