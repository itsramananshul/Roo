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
