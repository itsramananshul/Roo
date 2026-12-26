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

describe('act type and press with a ref', () => {
  function keysSession(target: 'element' | 'widget' | 'active' = 'element') {
    const calls: string[] = []
    const session = {
      ...mockSession(DIFF),
      input: () => ({
        focusForKeys: async (ref: string) => {
          calls.push(`focus ${ref}`)
          return target
        },
        type: async (text: string) => calls.push(`type ${text}`),
        press: async (key: string) => calls.push(`press ${key}`),
        readField: async () => null,
        readFocusedField: async () => null,
      }),
    } as unknown as BrowserSession
    const send = (args: Record<string, unknown>) =>
      executeTool(act, { page: 0, diff: 'none', ...args }, { session })
    return { calls, send, session }
  }

  it('sends the keys to that element, not to whatever has focus', async () => {
    const { calls, send } = keysSession()
    await send({ kind: 'type', ref: 'e2', text: 'hi' })
    await send({ kind: 'press', ref: 'e3', key: 'Enter' })
    await send({ kind: 'type', text: 'more' })
    expect(calls).toEqual([
      'focus e2',
      'type hi',
      'focus e3',
      'press Enter',
      'type more',
    ])
  })

  it('says when they went to the focused element instead', async () => {
    const press = { kind: 'press', ref: 'e3', key: 'Enter' }
    expect(textOf(await keysSession('active').send(press))).toContain(
      'e3 cannot take the keyboard',
    )
    // A list marks its option: that is where the key was meant to go.
    expect(textOf(await keysSession('widget').send(press))).toBe('ok (press)')
  })

  it('sends nothing while a dialog is open', async () => {
    const { calls, send, session } = keysSession()
    const dialog = { type: 'alert', message: 'Saved', url: '', openedAt: 0 }
    Object.assign(session, {
      pageUi: { supported: true, pendingDialog: () => dialog },
    })
    const result = await send({ kind: 'press', ref: 'e3', key: 'Enter' })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('was not run')
    expect(calls).toEqual([])
  })

  it('sends nothing when moving the keyboard opens a dialog', async () => {
    const { calls, session } = keysSession()
    let opened = (_dialog: unknown) => {}
    const input = {
      // The page checks the field that loses the keyboard, with an alert.
      focusForKeys: () => {
        opened({ type: 'alert', message: 'Bad date', url: '', openedAt: 0 })
        return new Promise(() => {})
      },
      press: async () => calls.push('press'),
    }
    Object.assign(session, {
      input: () => input,
      pageUi: {
        supported: true,
        pendingDialog: () => undefined,
        ensureTargetDiscovery: async () => {},
        popupCursor: () => 0,
        popupsSince: () => [],
        pendingFileChooser: () => undefined,
        onDialog: (_page: number, listener: (dialog: unknown) => void) => {
          opened = listener
          return () => {}
        },
      },
    })
    const result = await executeTool(
      act,
      { page: 0, kind: 'press', ref: 'e3', key: 'Enter', diff: 'none' },
      { session },
    )
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('nothing was sent')
    expect(calls).toEqual([])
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

describe('act type', () => {
  it('reports the field that got the text, for the recording', async () => {
    const login = {
      DOM: { resolveNode: async () => ({ object: { objectId: 'o' } }) },
      Runtime: {
        callFunctionOn: async () => ({
          result: { value: { sensitive: true } },
        }),
        releaseObject: async () => ({}),
      },
      Accessibility: {
        getPartialAXTree: async () => ({
          nodes: [{ role: { value: 'textbox' }, name: { value: 'Login' } }],
        }),
      },
    }
    const input = {
      type: async () => {},
      readFocusedField: async () => null,
      focusedNode: async (): Promise<unknown> => ({
        session: login,
        backendNodeId: 7,
      }),
    }
    const session = {
      ...mockSession(DIFF),
      input: () => input,
    } as unknown as BrowserSession
    const locatorsOf = async () => {
      const result = await executeTool(
        act,
        { page: 0, kind: 'type', text: 'hunter', diff: 'none' },
        { session, captureLocators: true },
      )
      return (result.structuredContent as { locators?: unknown }).locators
    }
    expect(await locatorsOf()).toEqual({
      focused: {
        role: 'textbox',
        name: 'Login',
        urlPattern: 'https://example.com/act',
        sensitive: true,
      },
    })
    input.focusedNode = async () => {
      throw new Error('cannot be read')
    }
    expect(await locatorsOf()).toBeUndefined()
  })
})
