/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Changing the access mode while the agent works.
 *
 * An agent's tools, prompt and (for a CLI agent) process are fixed when its
 * turn starts, so the turn in flight would keep working in the old mode. The
 * run therefore ends that turn between two steps and goes on with another one
 * in the new mode, the way "steer now" goes on with a new instruction
 * (turn-chain.ts). A step already under way is not cut off halfway.
 */

import type { ChatAccessMode } from '@roo/shared/schemas/agent'
import type { UIMessageChunk } from 'ai'
import { accessModeRules } from '../../agent/access-mode-rules'
import type { AskUserBroker } from '../../lib/ask-user/ask-user-broker'

const NARROWEST_FIRST: readonly ChatAccessMode[] = ['manual', 'auto', 'full']

/**
 * The stricter of two modes. Whatever is not the user picking a mode (a
 * message, a resumed run) goes through this, so it never widens a chat's.
 */
export function narrowerAccessMode(
  a: ChatAccessMode,
  b: ChatAccessMode,
): ChatAccessMode {
  return NARROWEST_FIRST.find((mode) => mode === a || mode === b) ?? a
}

/**
 * Answers what the agent is waiting to hear once the user switched to Full
 * access, which means "do not ask me". A tab handed to the user (a login, a
 * captcha) stays open: only they can finish it, in every mode.
 */
export function answerForFullAccess(
  broker: Pick<AskUserBroker, 'list' | 'answer'>,
  conversationId: string,
): void {
  for (const { id, kind } of broker.list(conversationId)) {
    if (kind === 'approval') {
      broker.answer(
        id,
        { approved: true, text: 'Given by switching to Full access.' },
        { unread: true },
      )
    } else if (kind === 'question') {
      broker.answer(id, {
        text: 'I switched to Full access instead of answering. Pick the most reasonable option yourself and go on.',
      })
    }
  }
}

/**
 * Finds the next point between two steps of a turn, from the turn's stream.
 *
 * A native agent starts its next step once every tool call of the current one
 * has returned. A CLI agent may nest calls (a sub-agent is one call that stays
 * open for minutes while its own calls come and go), so for it (`nested`) any
 * call that returns ends a step.
 */
export class StepBoundary {
  private readonly openCalls = new Set<string>()
  private waiting: (() => void) | undefined

  constructor(private readonly nested: boolean) {}

  observe(chunk: UIMessageChunk): void {
    if (chunk.type === 'tool-input-available') {
      // More input for a call under way, not a new step.
      if (this.openCalls.has(chunk.toolCallId)) return
      this.openCalls.add(chunk.toolCallId)
      // A step that begins after the request belongs to what comes next.
      this.reached()
    } else if (
      (chunk.type === 'tool-output-available' && !chunk.preliminary) ||
      chunk.type === 'tool-output-error' ||
      chunk.type === 'tool-output-denied'
    ) {
      this.openCalls.delete(chunk.toolCallId)
      if (this.nested || this.openCalls.size === 0) this.reached()
    }
  }

  /** Runs `action` once, now if no step is under way. */
  whenReached(action: () => void): void {
    this.waiting = action
    if (this.openCalls.size === 0) this.reached()
  }

  private reached(): void {
    const action = this.waiting
    this.waiting = undefined
    action?.()
  }
}

/**
 * Tells the agent about the change. It carries the rules themselves, because
 * a CLI agent that resumes its session may still hold the old mode's.
 */
export function accessModeChangedMessage(mode: ChatAccessMode): string {
  return `[The user changed the access mode while you were working. From now on these rules apply, in place of the earlier access mode's: ${accessModeRules(mode)}]\n\nContinue the task from where you stopped, under these rules. Do not redo steps that already succeeded.`
}
