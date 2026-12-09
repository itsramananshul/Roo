/**
 * @license
 * Copyright 2026 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * The RooLaunch voiceover: one line per scene. Plain data with no React, so
 * scripts/voice-roo-narration.ts can speak it and the timeline can stretch
 * each scene to fit its line.
 *
 * Every line is a claim about the product; keep it as true as the scene it
 * plays over (see README, "Feature check"). A scene left out by its feature
 * gate takes its line with it.
 */

import type { SceneId } from './timeline'

export interface NarrationLine {
  text: string
  /** Frames after the scene starts before the line begins. */
  at?: number
}

/** Frames after a scene starts before its line begins, by default. */
export const VOICE_LEAD = 10
/** Frames of quiet held after a line before the next scene starts. */
export const VOICE_TAIL = 14

export const NARRATION: Partial<Record<SceneId, NarrationLine>> = {
  tabs: { text: 'Work happens in tabs. Dozens of them.', at: 14 },
  repeat: { text: 'Copy. Paste. Repeat. All day long.', at: 16 },
  todo: { text: 'And the list only gets longer.', at: 16 },
  logo: { text: 'Meet Roo.', at: 40 },
  pillars: { text: 'An open-source browser, with an agent built in.' },
  prompt: { text: 'Just say what you need.' },
  agentRun: {
    text: 'It reads the page, pulls the data, and hands you a spreadsheet.',
  },
  oneChat: { text: 'One chat to ask, or to hand off the whole job.' },
  anyAgent: { text: 'Use any model, or the coding agents you already have.' },
  readsAnything: {
    text: 'It reads PDFs, Office files, even a scanned receipt.',
  },
  realWork: {
    text: 'And it does real work: spreadsheets, decks, forms, even a whole site.',
  },
  steer: { text: 'Steer it mid-run, without stopping it.' },
  playbooks: { text: 'Save any run as a playbook, and replay it later.' },
  schedules: { text: 'Schedule tasks with retries. Watch pages for changes.' },
  memory: { text: 'It remembers what matters. Never your passwords.' },
  voice: { text: 'Hold a key, and just talk.' },
  popups: {
    text: 'It clears pop-ups and prompts, and hands you the captcha.',
  },
  recall: { text: 'Turn on recall, and find that page from last week.' },
  private: {
    text: 'Open source. Local models, or your own keys. Updates verified from GitHub.',
  },
  agents: { text: 'Your browser, working for you.' },
  outro: { text: 'Roo. Free for Mac and Windows.', at: 20 },
}
