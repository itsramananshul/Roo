/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * The RooLaunch voiceover: one line per scene. Plain data with no React, so
 * scripts/voice-roo-narration.ts can speak it and the timeline can stretch
 * each scene to fit its line.
 *
 * Every line is a claim about the product; keep it as true as the scene it
 * plays over (see README, "Feature check"). A scene left out by its feature
 * gate takes its line with it.
 *
 * NARRATION_VOICE is the one place the voice is chosen. While it is null no
 * narration audio is generated; the timeline still leaves room for each line
 * using an estimate of its spoken length.
 */

import type { SceneId } from './timeline'

/**
 * The voice that speaks the narration; the one place it is set.
 * 'kokoro:<voice>' uses Kokoro-82M (open source, Apache-2.0) through
 * mlx-audio, e.g. 'kokoro:af_heart'. Any other value is a macOS `say` voice
 * name; 'system' uses the Spoken Content voice. null means no narration (the
 * soundtrack is music only). See scripts/voice-roo-narration.ts.
 */
export const NARRATION_VOICE: string | null = 'kokoro:af_heart'

/** Speaking rate for `say` voices, in words per minute (Kokoro ignores it). */
export const NARRATION_RATE = 178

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
  question: { text: 'What does your day actually look like?', at: 14 },
  apps: { text: 'Email. Chat. Tickets. Calendars.' },
  dayRuns: { text: 'All of it lives in your browser.' },
  tabs: { text: 'Tab after tab after tab.' },
  chaos: { text: 'Copy, paste, repeat.', at: 70 },
  hours: { text: 'Hours lost, every single week.', at: 24 },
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
  onDevice: {
    text: 'It runs on your computer. Your chats and memory are saved right there. Use local models, or your own keys.',
  },
  updates: {
    text: 'Updates come straight from GitHub, and each one is checked before it installs.',
  },
  agents: { text: 'Your browser, working for you.' },
  outro: { text: 'Roo. Free for Mac and Windows.', at: 20 },
}
