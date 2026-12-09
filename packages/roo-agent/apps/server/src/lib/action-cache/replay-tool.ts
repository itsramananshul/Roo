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
  type ToolContext,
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
import {
  dbSiteRecipeStore,
  recipeScope,
  type SiteRecipe,
  type SiteRecipeStore,
} from './site-recipe-store'
import { originOf } from './site-recipes'

export interface ReplayToolScope {
  conversationId?: string
}

export interface ReplayToolDeps {
  playbooks?: Pick<PlaybookStore, 'findByName'>
  cache?: ActionCacheStore
  recorder?: ActionCacheRecorder
  recipes?: Pick<SiteRecipeStore, 'get' | 'recordOutcome'>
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
  const recipes = deps.recipes ?? dbSiteRecipeStore

  return defineTool({
    name: 'playbook_replay',
    description:
      "Replay the cached actions of a playbook (by name), of a site recipe offered in an earlier tool result (by recipe id, in any conversation), or, with neither in a scheduled run, of this scheduled task, on a page in one call without re-planning. Each step reports [cache hit], [cache healed] or [cache model]. If a step's target cannot be found it stops and tells you which; for a playbook or scheduled task, snapshot the page, then call again with resumeFrom=<step> and healRef=<ref> to locate it (once) and continue; for a recipe, carry on with the normal tools. Steps that need a never-stored secret stop so you or the user can do them.",
    input: z
      .object({
        page: z.number().int().describe('Page id to replay on.'),
        name: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe('Playbook name; omit in a scheduled run for its task.'),
        recipe: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe(
            'Site recipe id from a [site recipes] hint; replays steps from an earlier visit to this site.',
          ),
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
      if (args.recipe) {
        return replayRecipeById(args.recipe, args, ctx, {
          cache,
          recipes,
          recorder,
          conversationId: scope.conversationId,
        })
      }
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

type ReplayArgs = { page: number; resumeFrom?: number }

/** Checks a recipe replay request, then replays it. */
async function replayRecipeById(
  id: string,
  args: ReplayArgs & { name?: string },
  ctx: ToolContext,
  deps: {
    cache: ActionCacheStore
    recipes: Pick<SiteRecipeStore, 'get' | 'recordOutcome'>
    recorder: ActionCacheRecorder
    conversationId?: string
  },
): Promise<ToolResult> {
  if (args.name) {
    return errorResult(
      'playbook_replay: pass either a playbook name or a recipe id, not both.',
    )
  }
  // A playbook or scheduled run being recorded would miss the replayed
  // steps and later replay into the wrong state.
  if (deps.recorder.isRecording(deps.conversationId)) {
    return errorResult(
      'playbook_replay: site recipes are not replayed while a playbook or scheduled run is being recorded. Do the steps with the normal browser tools.',
    )
  }
  const recipe = await deps.recipes.get(id)
  if (!recipe) {
    return errorResult(
      `No site recipe "${id}". Do the task with the normal browser tools.`,
    )
  }
  return replayRecipe(recipe, args, ctx, deps)
}

/**
 * Replays a site recipe. Unlike a playbook there is nothing to heal into
 * and nothing to record: each step's target is verified (page shape, role
 * and name) before it runs, and the first mismatch stops the replay with a
 * plain result so the model continues the task itself. The outcome is
 * counted so a recipe that keeps failing is no longer offered.
 */
async function replayRecipe(
  recipe: SiteRecipe,
  args: ReplayArgs,
  ctx: ToolContext,
  deps: {
    cache: ActionCacheStore
    recipes: Pick<SiteRecipeStore, 'recordOutcome'>
  },
): Promise<ToolResult> {
  const scope = recipeScope(recipe.id)
  const entries = await deps.cache.entries(scope, '')
  if (entries.length === 0) {
    return errorResult(
      `Site recipe "${recipe.id}" has no saved steps any more. Do the task with the normal browser tools.`,
    )
  }
  const startAt = (args.resumeFrom ?? 1) - 1
  if (startAt >= entries.length) {
    return errorResult(
      `resumeFrom ${args.resumeFrom} is past the last step of recipe "${recipe.id}" (${entries.length}).`,
    )
  }
  const driver = createCdpReplayDriver(ctx.session, args.page, ctx.signal)
  const first = entries[startAt]?.action
  if (first && first.kind !== 'navigate') {
    const here = originOf(await driver.currentUrl())
    if (here !== recipe.origin) {
      return errorResult(
        `Recipe "${recipe.id}" is for ${recipe.origin}, but page ${args.page} is on ${here ?? 'another page'}. Navigate there first, or do the task with the normal tools.`,
      )
    }
  }
  const outcome = await replayActions(
    entries.map((entry) => entry.action),
    driver,
    {
      startAt,
      onUpdate: (index, action, status) =>
        deps.cache.putStep(scope, '', index, action, status),
    },
  )
  for (const step of outcome.steps) {
    if (step.status === 'hit' && step.via === 'css') {
      await deps.cache.markStatus(scope, step.index, 'hit')
    }
  }
  const stopped = outcome.stoppedAt
  await deps.recipes
    .recordOutcome(
      recipe.id,
      outcome.completed
        ? 'success'
        : stopped?.reason === 'needs_value'
          ? 'used'
          : 'failure',
    )
    .catch(() => undefined)

  const lines = [
    `Reused steps from a previous visit to ${recipe.origin} (recipe "${recipe.id}"):`,
    ...stepLines(outcome.steps),
  ]
  const structured = {
    replay: {
      scope,
      recipe: recipe.id,
      source: 'site_recipe',
      total: entries.length,
      completed: outcome.completed,
      steps: outcome.steps.map((step) => ({
        index: step.index,
        label: step.label,
        status: step.status,
      })),
      ...(stopped && {
        stoppedAt: {
          step: stopped.index + 1,
          reason: stopped.reason,
          detail: stopped.detail,
        },
      }),
    },
  }
  if (outcome.completed) {
    lines.push(
      `All ${entries.length} steps done. Snapshot the page to check it shows what this request needs, then continue.`,
    )
  } else if (stopped) {
    const step = stopped.index + 1
    const what = describeStopped(stopped)
    lines.push(
      stopped.reason === 'needs_value'
        ? `Stopped at step ${step} (${what}): ${stopped.detail}. Do this step yourself (ask the user for the value, or let them type it); you may then call playbook_replay with recipe="${recipe.id}" and resumeFrom=${step + 1}.`
        : `Stopped at step ${step} (${what}): ${stopped.detail}. The page differs from the earlier visit from here, so nothing more was done. Take a snapshot and continue the task with the normal browser tools.`,
    )
  }
  return textResult(lines.join('\n'), structured)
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
