import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { clipboard } from './clipboard'
import { executeTool } from './framework'
import { keepTabLive } from './tab-guard'

interface FakeOptions {
  secure?: boolean
  focused?: boolean
  pageIgnoresPaste?: boolean
  permission?: 'granted' | 'denied' | 'prompt'
}

function fakeBrowser(options: FakeOptions = {}) {
  const calls: Array<[string, unknown]> = []
  const state = { clipboard: 'user copied this', field: '' }
  const secure = options.secure ?? true
  const session = {
    Runtime: {
      evaluate: async (params: { expression: string }) => {
        const e = params.expression
        calls.push(['Runtime.evaluate', e.slice(0, 40)])
        if (e === 'document.hasFocus()')
          return { result: { value: options.focused ?? false } }
        if (e.startsWith('window.isSecureContext'))
          return { result: { value: secure } }
        if (e === 'location.origin')
          return { result: { value: 'https://editor.test' } }
        if (e.startsWith('navigator.permissions.query'))
          return { result: { value: options.permission ?? 'prompt' } }
        if (e === 'navigator.clipboard.readText()')
          return { result: { value: state.clipboard } }
        if (e.startsWith('navigator.clipboard.writeText(')) {
          state.clipboard = JSON.parse(
            e.slice(
              'navigator.clipboard.writeText('.length,
              e.indexOf(').then'),
            ),
          )
          return { result: { value: true } }
        }
        if (e.startsWith('(function(t){')) {
          return { result: { value: true } }
        }
        if (e.includes('document.activeElement'))
          return { result: { value: state.field } }
        return { result: {} }
      },
      callFunctionOn: async () => ({ result: { value: 'cell text' } }),
      releaseObject: async () => ({}),
    },
    DOM: {
      resolveNode: async () => ({ object: { objectId: 'obj-1' } }),
    },
    Emulation: {
      setFocusEmulationEnabled: async (params: unknown) => {
        calls.push(['Emulation.setFocusEmulationEnabled', params])
      },
    },
    Page: { setWebLifecycleState: async () => ({}) },
    Input: {
      dispatchKeyEvent: async (params: {
        type: string
        commands?: string[]
      }) => {
        calls.push(['Input.dispatchKeyEvent', params.type])
        if (params.commands?.includes('paste') && !options.pageIgnoresPaste) {
          state.field += state.clipboard
        }
      },
      insertText: async (params: { text: string }) => {
        calls.push(['Input.insertText', params.text])
        state.field += params.text
      },
    },
  }
  const browser = {
    pages: {
      getSession: async () => ({ session, sessionId: 'page-session-1' }),
      getInfo: () => ({ url: 'https://editor.test/doc' }),
    },
    protocol: {
      Browser: {
        setPermission: async (params: unknown) => {
          calls.push(['Browser.setPermission', params])
        },
      },
    },
    input: () => ({
      focus: async (ref: string) => {
        calls.push(['focus', ref])
      },
    }),
    observe: () => ({
      resolveRef: async () => ({ session, backendNodeId: 9 }),
    }),
  } as unknown as BrowserSession
  return { browser, calls, state }
}

const textOf = (result: { content: unknown[] }) =>
  (result.content[0] as { text: string }).text

describe('clipboard tool', () => {
  it('reads with a temporary permission grant and focus emulation', async () => {
    const { browser, calls } = fakeBrowser()
    const result = await executeTool(
      clipboard,
      { page: 1, action: 'read' },
      { session: browser },
    )
    expect(result.isError).toBeFalsy()
    expect(textOf(result)).toContain('user copied this')
    expect(textOf(result)).toContain('UNTRUSTED_PAGE_CONTENT')
    const permissions = calls.filter(
      ([name]) => name === 'Browser.setPermission',
    )
    expect(
      permissions.map(([, p]) => (p as { setting: string }).setting),
    ).toEqual(['granted', 'prompt'])
    expect(
      calls.filter(([name]) => name === 'Emulation.setFocusEmulationEnabled'),
    ).toEqual([
      ['Emulation.setFocusEmulationEnabled', { enabled: true }],
      ['Emulation.setFocusEmulationEnabled', { enabled: false }],
    ])
  })

  it('leaves focus emulation on for a tab the agent keeps live', async () => {
    const { browser, calls } = fakeBrowser()
    expect(await keepTabLive(browser, 1)).toBe(true)
    calls.length = 0

    for (const args of [
      { page: 1, action: 'read' as const },
      { page: 1, action: 'write' as const, text: 'x' },
      { page: 1, action: 'paste' as const, text: 'y' },
    ]) {
      const result = await executeTool(clipboard, args, { session: browser })
      expect(result.isError).toBeFalsy()
    }
    expect(calls).not.toContainEqual([
      'Emulation.setFocusEmulationEnabled',
      { enabled: false },
    ])
  })

  it('frees the clipboard for other runs when a stuck call is stopped', async () => {
    const stuck = fakeBrowser({ focused: true, permission: 'granted' })
    const session = (
      (await stuck.browser.pages.getSession(1)) as unknown as {
        session: {
          Runtime: { evaluate: (p: { expression: string }) => Promise<unknown> }
        }
      }
    ).session
    const evaluate = session.Runtime.evaluate
    session.Runtime.evaluate = (params) =>
      params.expression === 'navigator.clipboard.readText()'
        ? new Promise(() => {})
        : evaluate(params)
    const stop = new AbortController()
    const hung = executeTool(
      clipboard,
      { page: 1, action: 'read' },
      { session: stuck.browser, signal: stop.signal },
    ).catch((error: Error) => error)
    await new Promise((resolve) => setTimeout(resolve, 10))
    stop.abort()
    expect(await hung).toBeInstanceOf(Error)

    const other = fakeBrowser({ focused: true, permission: 'granted' })
    const result = await executeTool(
      clipboard,
      { page: 1, action: 'read' },
      { session: other.browser },
    )
    expect(result.isError).toBeFalsy()
    expect(textOf(result)).toContain('user copied this')
  })

  it('does not touch permissions that are already granted', async () => {
    const { browser, calls } = fakeBrowser({
      permission: 'granted',
      focused: true,
    })
    await executeTool(
      clipboard,
      { page: 1, action: 'read' },
      { session: browser },
    )
    expect(calls.some(([name]) => name === 'Browser.setPermission')).toBe(false)
    expect(
      calls.some(([name]) => name === 'Emulation.setFocusEmulationEnabled'),
    ).toBe(false)
  })

  it('refuses to read on insecure pages', async () => {
    const { browser } = fakeBrowser({ secure: false })
    const result = await executeTool(
      clipboard,
      { page: 1, action: 'read' },
      { session: browser },
    )
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('secure context')
  })

  it('writes text or an element value', async () => {
    const { browser, state } = fakeBrowser()
    const result = await executeTool(
      clipboard,
      { page: 1, action: 'write', text: 'hello' },
      { session: browser },
    )
    expect(result.structuredContent).toMatchObject({ method: 'clipboard-api' })
    expect(state.clipboard).toBe('hello')
    await executeTool(
      clipboard,
      { page: 1, action: 'write', ref: 'e3' },
      { session: browser },
    )
    expect(state.clipboard).toBe('cell text')
  })

  it('uses execCommand copy on insecure pages', async () => {
    const { browser } = fakeBrowser({ secure: false })
    const result = await executeTool(
      clipboard,
      { page: 1, action: 'write', text: 'x' },
      { session: browser },
    )
    expect(result.structuredContent).toMatchObject({ method: 'exec-command' })
  })

  it('pastes through the clipboard into a focused ref', async () => {
    const { browser, calls, state } = fakeBrowser()
    const result = await executeTool(
      clipboard,
      { page: 1, action: 'paste', ref: 'e5', text: 'pasted' },
      { session: browser },
    )
    expect(calls[0]).toEqual(['focus', 'e5'])
    expect(state.field).toBe('pasted')
    expect(result.structuredContent).toMatchObject({
      method: 'paste',
      changed: true,
    })
  })

  it('falls back to insertText when the page ignores paste', async () => {
    const { browser, state } = fakeBrowser({ pageIgnoresPaste: true })
    const result = await executeTool(
      clipboard,
      { page: 1, action: 'paste', text: 'typed' },
      { session: browser },
    )
    expect(state.field).toBe('typed')
    expect(result.structuredContent).toMatchObject({
      method: 'insertText',
      changed: true,
    })
  })

  it('validates write arguments', async () => {
    const { browser } = fakeBrowser()
    expect(
      (
        await executeTool(
          clipboard,
          { page: 1, action: 'write' },
          { session: browser },
        )
      ).isError,
    ).toBe(true)
  })
})
