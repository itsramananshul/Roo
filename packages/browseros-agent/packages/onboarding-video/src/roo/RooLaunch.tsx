/**
 * @license
 * Copyright 2026 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * RooLaunch: Roo's launch video. Laid out at 1920x1080, 30 fps; rendered
 * at 4K with --scale=2, so every mock is drawn natively at that size. Its
 * arc follows the BrowserOS launch video (the problem, the reveal, what it
 * does, the promise), with an opening and features designed for Roo, a
 * narrated voiceover (./narration.ts) and Roo's brand. Scene order and timing live in
 * ./timeline.ts; the soundtrack is synthesised by
 * scripts/synth-roo-soundtrack.ts from that same timeline.
 */

import type { FC } from 'react'
import { AbsoluteFill, Audio, Sequence, staticFile } from 'remotion'
import { Backdrops, SceneShell } from './components/stage'
import { SceneRepeat, SceneTabs, SceneTodo } from './scenes/Act1'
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
import { SceneAgents, SceneOutro, ScenePrivate } from './scenes/Act4'
import { PLACED_SCENES, type SceneId } from './timeline'

const SCENE_COMPONENTS: Record<SceneId, FC> = {
  tabs: SceneTabs,
  repeat: SceneRepeat,
  todo: SceneTodo,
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
  private: ScenePrivate,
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
