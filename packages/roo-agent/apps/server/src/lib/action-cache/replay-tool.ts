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
 * A step that opens a dialog ends the call as well: the agent answers the
 * dialog, then resumes after that step instead of starting over.
 *
 * When replay stops for good (a stored-secret step, a failed heal), the
 * conversation goes back to recording from that step, so whatever the model
 * does next replaces the old steps once the request is complete.
 */

import type { CachedAction } from '@roo/browser-mcp/action-cache/cached-action'
import { createCdpReplayDriver } from '@roo/browser-mcp/action-cache/cdp-driver'
import {
  captureLocator,
  refIdentity,
} from '@roo/browser-mcp/action-cache/locator'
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
  redactCachedAction,
} from './action-cache-recorder'
import { type ActionCacheStore, dbActionCacheStore } from './action-cache-store'
import {
  dbSiteRecipeStore,
  type RecipeOutcome,
  recipeScope,
  type SiteRecipe,
  type SiteRecipeStore,
} from './site-recipe-store'
import {
  describeRecipeStep,
  isSubmitLikeStep,
  needsTypedValue,
  originOf,
  saysSubmit,
} from './site-recipes'

/** Characters of one remaining step listed when a recipe replay stops. */
const MAX_REMAINING_STEP_CHARS = 160

function remainingSteps(
  actions: readonly CachedAction[],
  from: number,
): string[] {
  return actions.slice(from).map((action, offset) => {
    const text = describeRecipeStep(action)
    const step =
      text.length > MAX_REMAINING_STEP_CHARS
        ? `${text.slice(0, MAX_REMAINING_STEP_CHARS - 1)}…`
        : text
    return `  ${from + offset + 1}. ${step}`
  })
}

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
      // Of the request this call belongs to, never of a later one.
      const recording = ctx.signal?.aborted
        ? undefined
        : recorder.current(scope.conversationId)
      let target: (RecordingScope & { label: string }) | undefined
      if (args.name) {
        const found = await playbooks.findByName(args.name, 'skill')
        // Replay acts at once, so a name that is only close must not pick the
        // task: playbook_run names the match and lets the caller decide.
        if (found?.match !== 'exact') {
          return errorResult(
            `No skill named exactly "${args.name}", so nothing was replayed. Get the steps with playbook_run and carry them out yourself.`,
          )
        }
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
        const recorded = recording?.begin(target)
          ? '; this run is being recorded, so the next run can replay it'
          : ''
        return textResult(
          `No cached actions for ${target.label} yet. Do the task step by step with the browser tools${recorded}.`,
          { replay: { scope: target.scope, status: 'no_cache', steps: [] } },
        )
      }
      const startAt = (args.resumeFrom ?? 1) - 1
      if (startAt >= entries.length) {
        return errorResult(
          `resumeFrom ${args.resumeFrom} is past the last cached step (${entries.length}).`,
        )
      }
      // Replay drives the page itself; it is not recorded as model steps.
      recording?.replay(target.scope, startAt)
      let healUsed = false
      const notices: string[] = []
      const driver = createCdpReplayDriver(ctx.session, args.page, {
        call: ctx,
        onNotice: (notice) => notices.push(notice),
      })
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
                entry && refIdentity(entry),
              )
              return { backendNodeId: resolved.backendNodeId, locator }
            } catch {
              // An unknown or stale ref is a failed heal, not a crash.
              return undefined
            }
          },
          onUpdate: (index, action, status) =>
            cache.putStep(
              target.scope,
              target.version,
              index,
              redactCachedAction(action),
              status,
            ),
          commits: (action) => saysSubmit(action.locator),
        },
      )
      for (const step of outcome.steps) {
        // Rewritten steps were counted by putStep; count the plain hits.
        if (step.status === 'hit' && step.via === 'css') {
          await cache.markStatus(target.scope, step.index, 'hit')
        }
      }
      // A replay the user cut short stops as well, but nobody continues it.
      if (outcome.stoppedAt && !ctx.signal?.aborted) {
        const { index, reason } = outcome.stoppedAt
        // After a dialog or a refused repeat the stored steps stay as they are.
        const keepsSteps = reason === 'dialog' || reason === 'refused'
        if (!keepsSteps) {
          recording?.resumeAt(target, index, {
            // Only this one is followed by "call playbook_replay again".
            oneStep: reason === 'needs_value',
            // A stale target may be skipped outright with resumeFrom=step+1.
            skippable: reason === 'needs_model',
          })
        }
      }
      return replayResult(target.label, target.scope, entries.length, outcome, {
        healAttempted: healUsed,
        notices,
        fullAccess: ctx.fullAccess === true,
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
 * plain result so the model continues the task itself. It never performs a
 * step that submits (send, pay, order, delete, Enter in a form): it stops
 * before it and lists what remains, so the model does that step only when
 * this request asks for it. The outcome is counted so a recipe that keeps
 * failing is no longer offered.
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
  const notices: string[] = []
  const driver = createCdpReplayDriver(ctx.session, args.page, {
    call: ctx,
    onNotice: (notice) => notices.push(notice),
  })
  const first = entries[startAt]?.action
  if (first && first.kind !== 'navigate') {
    const here = originOf(await driver.currentUrl())
    if (here !== recipe.origin) {
      return errorResult(
        `Recipe "${recipe.id}" is for ${recipe.origin}, but page ${args.page} is on ${here ?? 'another page'}. Navigate there first, or do the task with the normal tools.`,
      )
    }
  }
  const actions = entries.map((entry) => entry.action)
  // Replay ends before the first step that would submit something.
  const submitAt = actions.findIndex(
    (action, index) =>
      index >= startAt && isSubmitLikeStep(action, actions[index - 1]),
  )
  const end = submitAt === -1 ? actions.length : submitAt
  const outcome = await replayActions(actions.slice(0, end), driver, {
    startAt,
    onUpdate: (index, action, status) =>
      deps.cache.putStep(scope, '', index, redactCachedAction(action), status),
    commits: (action) => saysSubmit(action.locator),
  })
  for (const step of outcome.steps) {
    if (step.status === 'hit' && step.via === 'css') {
      await deps.cache.markStatus(scope, step.index, 'hit')
    }
  }
  const heldBack = outcome.completed && submitAt !== -1
  // The user stopping the replay says nothing about whether the recipe fits.
  if (!ctx.signal?.aborted) {
    await deps.recipes
      .recordOutcome(recipe.id, recipeOutcome(outcome, heldBack))
      .catch(() => undefined)
  }
  const stopAt = heldBack ? submitAt : -1
  return recipeResult(
    recipe,
    scope,
    actions,
    outcome,
    stopAt,
    notices,
    ctx.fullAccess === true,
  )
}

function recipeOutcome(
  outcome: ReplayOutcome,
  heldBack: boolean,
): RecipeOutcome {
  if (heldBack) return 'used'
  if (outcome.completed) return 'success'
  // The recipe still fits the site when only a value or an answer is missing.
  return outcome.stoppedAt?.reason === 'needs_model' ||
    outcome.stoppedAt?.reason === 'failed'
    ? 'failure'
    : 'used'
}

/** The tool result of a recipe replay: what ran, and what is left. */
function recipeResult(
  recipe: SiteRecipe,
  scope: string,
  actions: readonly CachedAction[],
  outcome: ReplayOutcome,
  submitAt: number,
  notices: readonly string[],
  fullAccess: boolean,
): ToolResult {
  const stopped = outcome.stoppedAt
  const submitAction = submitAt === -1 ? undefined : actions[submitAt]
  const lines = [
    `Reused steps from a previous visit to ${recipe.origin} (recipe "${recipe.id}"):`,
    ...stepLines(outcome.steps),
    ...notices,
  ]
  const structured = {
    replay: {
      scope,
      recipe: recipe.id,
      source: 'site_recipe',
      total: actions.length,
      completed: outcome.completed && !submitAction,
      steps: outcome.steps.map((step) => ({
        index: step.index,
        label: step.label,
        status: step.status,
      })),
      ...(submitAction && {
        stoppedAt: {
          step: submitAt + 1,
          reason: 'needs_confirmation',
          detail: 'this step would submit or change something',
        },
      }),
      ...(stopped && {
        stoppedAt: {
          step: stopped.index + 1,
          reason: stopped.reason,
          detail: typedValueDetail(stopped) ?? stopped.detail,
        },
      }),
    },
  }
  if (submitAction) {
    const step = submitAt + 1
    const next =
      step < actions.length
        ? `After that step you may call playbook_replay with recipe="${recipe.id}" and resumeFrom=${step + 1}, or carry on with the normal browser tools.`
        : 'That was the last step of the recipe; check the page shows the result, then continue with the normal browser tools.'
    const decide = fullAccess
      ? 'do this step yourself if this request clearly asks for it; in Full access decide yourself whether it is needed and say what you chose.'
      : 'do this step yourself only if this request clearly asks for it, otherwise ask the user first.'
    lines.push(
      `Stopped before step ${step} (${describeRecipeStep(submitAction)}): it would submit or change something, so replay does not do it. Snapshot the page and check it; ${decide} Steps left from the earlier visit:`,
      ...remainingSteps(actions, submitAt),
      next,
    )
  } else if (outcome.completed) {
    lines.push(
      `All ${actions.length} steps done. Snapshot the page to check it shows what this request needs, then continue.`,
    )
  } else if (stopped?.reason === 'dialog' || stopped?.reason === 'refused') {
    const target = `recipe="${recipe.id}" and `
    lines.push(goOnLine(stopped, actions.length, target))
  } else if (stopped) {
    const step = stopped.index + 1
    const what = describeStopped(stopped)
    const detail = typedValueDetail(stopped) ?? stopped.detail
    const valueNext =
      stopped.index + 1 < actions.length
        ? `; you may then call playbook_replay with recipe="${recipe.id}" and resumeFrom=${step + 1}.`
        : '. That was the last step.'
    const valueHelp = fullAccess
      ? 'use the value this request gives, or pick the most reasonable value and say what you chose'
      : 'use the value this request gives, or ask the user for it, or let them type it'
    lines.push(
      stopped.reason === 'needs_value'
        ? `Stopped at step ${step} (${what}): ${detail}. Do this step yourself (${valueHelp})${valueNext} Steps left from the earlier visit:`
        : `Stopped at step ${step} (${what}): ${detail}. The page differs from the earlier visit from here, so nothing more was done. Take a snapshot and continue the task with the normal browser tools. Steps left from the earlier visit:`,
      ...remainingSteps(actions, stopped.index),
    )
  }
  return textResult(lines.join('\n'), structured)
}

function replayResult(
  label: string,
  scopeKey: string,
  total: number,
  outcome: ReplayOutcome,
  options: {
    healAttempted: boolean
    notices: readonly string[]
    fullAccess: boolean
  },
): ToolResult {
  const lines = [
    `Replayed ${label} from the action cache:`,
    ...stepLines(outcome.steps),
    ...options.notices,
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
      `All ${total} cached steps done. Check the page shows the expected result. If the task asks for more than these steps did, do the rest yourself.`,
    )
    return textResult(lines.join('\n'), structured)
  }
  const stopped = outcome.stoppedAt
  if (!stopped) return textResult(lines.join('\n'), structured)
  const step = stopped.index + 1
  const what = describeStopped(stopped)
  if (stopped.reason === 'dialog' || stopped.reason === 'refused') {
    lines.push(goOnLine(stopped, total))
  } else if (stopped.reason === 'needs_model' && !options.healAttempted) {
    const stale =
      step < total
        ? `If the step no longer applies, do it your own way and call playbook_replay with resumeFrom=${step + 1}.`
        : 'If the step no longer applies, do it your own way; that was the last step.'
    lines.push(
      `Stopped at step ${step} (${what}): ${stopped.detail}.`,
      `Take a snapshot, find that element, then call playbook_replay again with resumeFrom=${step} and healRef=<its ref>. ${stale}`,
    )
  } else if (stopped.reason === 'needs_value') {
    const valueHelp = options.fullAccess
      ? 'use the value this request gives, or pick the most reasonable value and say what you chose'
      : 'ask the user for the value, or let them type it'
    lines.push(
      step < total
        ? `Stopped at step ${step} (${what}): ${stopped.detail}. Do this step yourself (${valueHelp}), then call playbook_replay with resumeFrom=${step + 1}.`
        : `Stopped at step ${step} (${what}): ${stopped.detail}. Do this step yourself (${valueHelp}); that was the last step.`,
    )
  } else {
    lines.push(
      `Stopped at step ${step} (${what}): ${stopped.detail}. Finish the remaining steps yourself; they are being recorded so the next run can replay them.`,
    )
  }
  return textResult(lines.join('\n'), structured)
}

/** After a dialog or a refused repeat: what happened, and where to go on. */
function goOnLine(
  stopped: NonNullable<ReplayOutcome['stoppedAt']>,
  total: number,
  target = '',
): string {
  const step = stopped.index + 1
  const what = `step ${step} (${describeStopped(stopped)})`
  const resumeAt = (next: number) =>
    next > total
      ? 'That was the last step.'
      : `Then call playbook_replay with ${target}resumeFrom=${next} to continue.`
  if (stopped.reason === 'refused') {
    return `Stopped before ${what}: ${stopped.detail} Do not start the replay over. When it is certain that this step was done, go on after it. ${resumeAt(step + 1)}`
  }
  const answer = `${stopped.detail} Answer it as the task needs and check the page.`
  return stopped.done
    ? `Replay did ${what} and stopped, because a dialog is open. Do not do step ${step} again. ${answer} ${resumeAt(step + 1)}`
    : `Stopped before ${what}: a dialog is open. ${answer} ${resumeAt(step)}`
}

/** A placeholder step (typed text the recipe did not keep), explained. */
function typedValueDetail(
  stopped: NonNullable<ReplayOutcome['stoppedAt']>,
): string | undefined {
  if (stopped.reason !== 'needs_value' || !needsTypedValue(stopped.action)) {
    return undefined
  }
  return 'the text typed here last time was not saved with the recipe'
}

function describeStopped(
  stopped: NonNullable<ReplayOutcome['stoppedAt']>,
): string {
  const locator = stopped.action.locator
  const target = locator ? ` ${locator.role} "${locator.name}"` : ''
  return `${stopped.action.kind}${target}`
}
