/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * `playbook_replay`: runs a playbook's (or the current scheduled task's)
 * cached actions in one tool call, with no model call per step.
 *
 *   call 1: replay from the start ----------------------> done (all hits)
 *              | a target cannot be found
 *              v
 *           stop at step i, ask the model to locate it once
 *   call 2: resumeFrom=i, healRef=<ref the model found> -> step i "healed",
 *           its cache entry rewritten, replay continues
 *
 * When replay stops for good (a stored-secret step, a failed heal), the
 * conversation goes back to recording from that step, so whatever the model
 * does next is written into the cache for the following run.
 */

import { createCdpReplayDriver } from '@roo/browser-mcp/action-cache/cdp-driver'
import { captureLocator } from '@roo/browser-mcp/action-cache/locator'
import {
  type ReplayOutcome,
  type ReplayStepReport,
  replayActions,
} from '@roo/browser-mcp/action-cache/replay'
import {
  defineTool,
  errorResult,
  type ToolDefinition,
  type ToolResult,
  textResult,
} from '@roo/browser-mcp/tools/framework'
import { z } from 'zod/v4'
import {
  dbPlaybookStore,
  type PlaybookStore,
} from '../playbooks/playbook-store'
import {
  type ActionCacheRecorder,
  actionCacheRecorder,
  playbookScope,
  type RecordingScope,
} from './action-cache-recorder'
import { type ActionCacheStore, dbActionCacheStore } from './action-cache-store'

export interface ReplayToolScope {
  conversationId?: string
}

export interface ReplayToolDeps {
  playbooks?: Pick<PlaybookStore, 'findByName'>
  cache?: ActionCacheStore
  recorder?: ActionCacheRecorder
}

/** Text tag per status; the run timeline reads these. */
const STATUS_TAG: Record<ReplayStepReport['status'], string> = {
  hit: '[cache hit]',
  healed: '[cache healed]',
  model: '[cache model]',
}

function stepLines(steps: readonly ReplayStepReport[]): string[] {
  return steps.map(
    (step) => `${STATUS_TAG[step.status]} ${step.index + 1}. ${step.label}`,
  )
}

export function createPlaybookReplayTool(
  scope: ReplayToolScope,
  deps: ReplayToolDeps = {},
): ToolDefinition {
  const playbooks = deps.playbooks ?? dbPlaybookStore
  const cache = deps.cache ?? dbActionCacheStore
  const recorder = deps.recorder ?? actionCacheRecorder

  return defineTool({
    name: 'playbook_replay',
    description:
      "Replay the cached actions of a playbook (by name) or, with no name in a scheduled run, of this scheduled task, on a page in one call without re-planning. Each step reports [cache hit], [cache healed] or [cache model]. If a step's target cannot be found it stops and tells you which; snapshot the page, then call again with resumeFrom=<step> and healRef=<ref> to locate it (once) and continue. Steps that need a never-stored secret stop so you or the user can do them.",
    input: z
      .object({
        page: z.number().int().describe('Page id to replay on.'),
        name: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe('Playbook name; omit in a scheduled run for its task.'),
        resumeFrom: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe('1-based step to continue from.'),
        healRef: z
          .string()
          .max(32)
          .optional()
          .describe(
            'Ref (from your latest snapshot) of the target for step resumeFrom, when replay could not find it.',
          ),
      })
      .strict(),
    annotations: { title: 'Replay cached playbook', destructiveHint: true },
    handler: async (args, ctx) => {
      let target: (RecordingScope & { label: string }) | undefined
      if (args.name) {
        const found = await playbooks.findByName(args.name, 'skill')
        if (!found) return errorResult(`No playbook named "${args.name}".`)
        target = {
          ...playbookScope(found.playbook.id, found.playbook.steps),
          label: `playbook "${found.playbook.name}"`,
        }
      } else {
        const scheduled = recorder.scheduledScope(scope.conversationId)
        if (!scheduled) {
          return errorResult(
            'playbook_replay: pass a playbook name (no scheduled task is running in this conversation).',
          )
        }
        target = { ...scheduled, label: 'this scheduled task' }
      }

      const entries = await cache.entries(target.scope, target.version)
      if (entries.length === 0) {
        if (scope.conversationId) {
          recorder.begin(scope.conversationId, target)
        }
        return textResult(
          `No cached actions for ${target.label} yet. Do the task step by step with the browser tools; this run is being recorded, so the next run can replay it.`,
          { replay: { scope: target.scope, status: 'no_cache', steps: [] } },
        )
      }
      // Replay drives the page itself; it is not recorded as model steps.
      if (scope.conversationId) recorder.stop(scope.conversationId)

      const startAt = (args.resumeFrom ?? 1) - 1
      if (startAt >= entries.length) {
        return errorResult(
          `resumeFrom ${args.resumeFrom} is past the last cached step (${entries.length}).`,
        )
      }
      let healUsed = false
      const driver = createCdpReplayDriver(ctx.session, args.page, ctx.signal)
      const outcome = await replayActions(
        entries.map((entry) => entry.action),
        driver,
        {
          startAt,
          heal: async (index) => {
            if (healUsed || !args.healRef || index !== startAt) {
              return undefined
            }
            healUsed = true
            try {
              const observer = ctx.session.observe(args.page)
              const entry = observer.lastRefs.get(args.healRef)
              const resolved = await observer.resolveRef(args.healRef)
              const locator = await captureLocator(
                resolved.session,
                resolved.backendNodeId,
                await driver.currentUrl(),
                entry ? { role: entry.role, name: entry.name } : undefined,
              )
              return { backendNodeId: resolved.backendNodeId, locator }
            } catch {
              // An unknown or stale ref is a failed heal, not a crash.
              return undefined
            }
          },
          onUpdate: (index, action, status) =>
            cache.putStep(target.scope, target.version, index, action, status),
        },
      )
      for (const step of outcome.steps) {
        // Rewritten steps were counted by putStep; count the plain hits.
        if (step.status === 'hit' && step.via === 'css') {
          await cache.markStatus(target.scope, step.index, 'hit')
        }
      }
      if (!outcome.completed && outcome.stoppedAt && scope.conversationId) {
        const stoppedAt = outcome.stoppedAt.index
        // A step the model must do (no heal, a secret) is recorded in place.
        if (outcome.stoppedAt.reason !== 'needs_model' || healUsed) {
          recorder.resumeAt(scope.conversationId, target, stoppedAt)
        }
      }
      return replayResult(target.label, target.scope, entries.length, outcome, {
        healAttempted: healUsed,
      })
    },
  })
}

function replayResult(
  label: string,
  scopeKey: string,
  total: number,
  outcome: ReplayOutcome,
  options: { healAttempted: boolean },
): ToolResult {
  const lines = [
    `Replayed ${label} from the action cache:`,
    ...stepLines(outcome.steps),
  ]
  const structured = {
    replay: {
      scope: scopeKey,
      total,
      completed: outcome.completed,
      steps: outcome.steps.map((step) => ({
        index: step.index,
        label: step.label,
        status: step.status,
      })),
      ...(outcome.stoppedAt && {
        stoppedAt: {
          step: outcome.stoppedAt.index + 1,
          reason: outcome.stoppedAt.reason,
          detail: outcome.stoppedAt.detail,
        },
      }),
    },
  }
  if (outcome.completed) {
    lines.push(
      `All ${total} cached steps done. Check the page shows the expected result.`,
    )
    return textResult(lines.join('\n'), structured)
  }
  const stopped = outcome.stoppedAt
  if (!stopped) return textResult(lines.join('\n'), structured)
  const step = stopped.index + 1
  const what = describeStopped(stopped)
  if (stopped.reason === 'needs_model' && !options.healAttempted) {
    lines.push(
      `Stopped at step ${step} (${what}): ${stopped.detail}.`,
      `Take a snapshot, find that element, then call playbook_replay again with resumeFrom=${step} and healRef=<its ref>. If the step no longer applies, do it your own way and call playbook_replay with resumeFrom=${step + 1}.`,
    )
  } else if (stopped.reason === 'needs_value') {
    lines.push(
      `Stopped at step ${step} (${what}): ${stopped.detail}. Do this step yourself (ask the user for the value, or let them type it), then call playbook_replay with resumeFrom=${step + 1}.`,
    )
  } else {
    lines.push(
      `Stopped at step ${step} (${what}): ${stopped.detail}. Finish the remaining steps yourself; they are being recorded so the next run can replay them.`,
    )
  }
  return textResult(lines.join('\n'), structured)
}

function describeStopped(
  stopped: NonNullable<ReplayOutcome['stoppedAt']>,
): string {
  const locator = stopped.action.locator
  const target = locator ? ` ${locator.role} "${locator.name}"` : ''
  return `${stopped.action.kind}${target}`
}
