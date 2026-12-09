/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import type { ToolResult } from '@roo/browser-mcp/tools/framework'
import type { BrowserToolEffectContext } from '../../../../src/api/services/mcp/browser-tool-dispatch'
import {
  applyFailureStreaks,
  escalationHint,
  FAILURE_STREAK_LIMITS,
  FailureStreaks,
  failureKey,
} from '../../../../src/api/services/mcp/effects/failure-streaks'

function context(
  runId: string | undefined,
  args: Record<string, unknown>,
  result: ToolResult,
): BrowserToolEffectContext {
  return {
    call: {
      tool: { name: 'act' },
      args,
      ...(runId && { run: { runId } }),
    },
    result,
    durationMs: 1,
  } as unknown as BrowserToolEffectContext
}

const failed: ToolResult = {
  content: [{ type: 'text', text: 'act failed: Unknown ref e12' }],
  isError: true,
}
const succeeded: ToolResult = { content: [{ type: 'text', text: 'ok' }] }

function hintOf(result: ToolResult | undefined): string | undefined {
  const last = result?.content.at(-1)
  return last?.type === 'text' && last.text.startsWith('[Recovery]')
    ? last.text
    : undefined
}

describe('failure streaks', () => {
  it('tells the model to switch strategy once the same call keeps failing', async () => {
    const runId = crypto.randomUUID()
    const click = { page: 1, kind: 'click', ref: 'e12' }

    expect(await applyFailureStreaks(context(runId, click, failed))).toBe(
      undefined,
    )
    const second = await applyFailureStreaks(context(runId, click, failed))
    expect(hintOf(second ?? undefined)).toContain(
      'This same act call has now failed 2 times. Do not repeat it.',
    )
    // The original failure text is kept ahead of the hint.
    expect(second?.content[0]).toEqual(failed.content[0])
    expect(second?.isError).toBe(true)

    // Success of that call clears its count.
    await applyFailureStreaks(context(runId, click, succeeded))
    expect(await applyFailureStreaks(context(runId, click, failed))).toBe(
      undefined,
    )
  })

  it('counts a different target separately, but escalates a long failing streak', () => {
    const streaks = new FailureStreaks()
    const run = 'run'
    let last = streaks.record(run, failureKey('act', { ref: 'e1' }), true)
    expect(escalationHint('act', last)).toBeUndefined()
    for (let ref = 2; ref <= FAILURE_STREAK_LIMITS.ANY_CALL; ref++) {
      last = streaks.record(run, failureKey('act', { ref: `e${ref}` }), true)
    }
    expect(last.sameCall).toBe(1)
    expect(escalationHint('act', last)).toContain(
      `${FAILURE_STREAK_LIMITS.ANY_CALL} browser calls in a row have failed`,
    )
    // Any success resets the run-wide streak.
    streaks.record(run, failureKey('snapshot', { page: 1 }), false)
    last = streaks.record(run, failureKey('act', { ref: 'e9' }), true)
    expect(escalationHint('act', last)).toBeUndefined()
  })

  it('keeps runs apart and ignores calls outside a run', async () => {
    const click = { page: 1, kind: 'click', ref: 'e5' }
    await applyFailureStreaks(context('run-a', click, failed))
    expect(
      await applyFailureStreaks(context('run-b', click, failed)),
    ).toBeUndefined()
    expect(
      await applyFailureStreaks(context(undefined, click, failed)),
    ).toBeUndefined()
    expect(
      await applyFailureStreaks(context(undefined, click, failed)),
    ).toBeUndefined()
  })

  it('identifies a call by tool, page, kind and target, not by typed text', () => {
    expect(
      failureKey('act', { page: 2, kind: 'fill', ref: 'e3', value: 'a' }),
    ).toBe(failureKey('act', { page: 2, kind: 'fill', ref: 'e3', value: 'b' }))
    expect(failureKey('act', { page: 2, kind: 'fill', ref: 'e3' })).not.toBe(
      failureKey('act', { page: 2, kind: 'fill', ref: 'e4' }),
    )
  })
})
