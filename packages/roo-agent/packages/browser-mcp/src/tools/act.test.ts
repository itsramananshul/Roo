import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { SnapshotDiff } from '@roo/browser-core/core/snapshot/diff'
import { act } from './act'
import { executeTool } from './framework'

const DIFF: SnapshotDiff = {
  changed: true,
  text: 'DIFF_BODY_MARKER + button "Save" [ref=e1]',
  added: 3,
  removed: 1,
}

// Minimal session: act(kind=focus) only calls input().focus, and the post-action
// diff reads observe().diff() plus pages.getInfo for the origin.
function mockSession(diff: SnapshotDiff): BrowserSession {
  return {
    input: () => ({ focus: async () => {} }),
    observe: () => ({ diff: async () => diff }),
    pages: { getInfo: () => ({ url: 'https://example.com/act' }) },
  } as unknown as BrowserSession
}

function textOf(result: { content?: unknown } | undefined): string {
  if (!Array.isArray(result?.content)) return ''
  return result.content
    .filter(
      (item): item is { type: 'text'; text: string } =>
        typeof item === 'object' &&
        item !== null &&
        'type' in item &&
        (item as { type: unknown }).type === 'text' &&
        'text' in item &&
        typeof (item as { text: unknown }).text === 'string',
    )
    .map((item) => item.text)
    .join('\n')
}

describe('act diff control (#2700)', () => {
  it('includes the full diff by default', async () => {
    const result = await executeTool(
      act,
      { page: 0, kind: 'focus', ref: 'e1' },
      { session: mockSession(DIFF) },
    )
    const text = textOf(result)
    expect(text).toContain('ok (focus)')
    expect(text).toContain('[Page 0 diff]')
    expect(text).toContain('DIFF_BODY_MARKER')
  })

  it('skips the diff entirely for diff="none"', async () => {
    const result = await executeTool(
      act,
      { page: 0, kind: 'focus', ref: 'e1', diff: 'none' },
      { session: mockSession(DIFF) },
    )
    const text = textOf(result)
    expect(text).toContain('ok (focus)')
    expect(text).not.toContain('[Page 0 diff]')
    expect(text).not.toContain('Additional context')
    expect(text).not.toContain('DIFF_BODY_MARKER')
  })

  it('returns change counts only for diff="summary"', async () => {
    const result = await executeTool(
      act,
      { page: 0, kind: 'focus', ref: 'e1', diff: 'summary' },
      { session: mockSession(DIFF) },
    )
    const text = textOf(result)
    expect(text).toContain('[Page 0 diff]')
    expect(text).toContain('3 added, 1 removed')
    expect(text).not.toContain('DIFF_BODY_MARKER')
  })
})

describe('act check and uncheck', () => {
  it('says when the control still shows the old state', async () => {
    const outcomes = {
      check: { clicked: true, checked: false },
      uncheck: { clicked: false, checked: null as boolean | null },
    }
    const session = {
      ...mockSession(DIFF),
      input: () => ({
        check: async () => outcomes.check,
        uncheck: async () => outcomes.uncheck,
      }),
    } as unknown as BrowserSession
    const run = async (kind: string) =>
      executeTool(act, { page: 0, kind, ref: 'e1', diff: 'none' }, { session })
    const late = await run('check')
    // Not an error: that would invite the click that turns it back.
    expect(late.isError).toBeFalsy()
    expect(textOf(late)).toContain('still shows unchecked')
    expect(textOf(await run('uncheck'))).toContain('Nothing was clicked')
    outcomes.uncheck = { clicked: true, checked: true }
    expect(textOf(await run('uncheck'))).toContain('still shows checked')
    outcomes.check = { clicked: true, checked: true }
    expect(textOf(await run('check'))).toBe('ok (check)')
  })
})
