import { describe, expect, it } from 'bun:test'
import type { PageInfo } from '@roo/browser-core/core/pages'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { tabOwnershipOf } from '@roo/browser-core/core/tab-ownership'
import type { WindowInfo } from '@roo/browser-core/core/windows'
import { z } from 'zod/v4'
import {
  defineTool,
  executeTool,
  type ToolResult,
  textResult,
} from './framework'
import { visibleToCaller, withoutHiddenPages } from './private-tabs'
import { tab_groups } from './tab-groups'
import { tabs } from './tabs'
import { windows } from './windows'

const text = (result: ToolResult) =>
  result.content
    .map((item) => (item.type === 'text' ? item.text : ''))
    .join('\n')

const normalPage: PageInfo = {
  pageId: 1,
  targetId: 'normal-target',
  tabId: 11,
  url: 'https://normal.example/',
  title: 'Normal',
  isActive: true,
  isLoading: false,
  loadProgress: 1,
  isPinned: false,
  windowId: 1,
}

const privatePage: PageInfo = {
  pageId: 2,
  targetId: 'private-target',
  tabId: 22,
  url: 'https://private.example/',
  title: 'Private',
  isActive: true,
  isLoading: false,
  loadProgress: 1,
  isPinned: false,
  windowId: 2,
  isPrivate: true,
}

const normalWindow: WindowInfo = {
  windowId: 1,
  windowType: 'normal',
  bounds: {},
  isActive: false,
  isVisible: true,
  tabCount: 1,
  browserContextId: 'Default',
  browserProfileId: 'Default',
}

const privateWindow: WindowInfo = {
  windowId: 2,
  windowType: 'normal',
  bounds: {},
  isActive: true,
  isVisible: true,
  tabCount: 1,
  browserContextId: 'Default',
}

function browserSession(active: PageInfo = privatePage) {
  return {
    // Shared by the per-call wrappers of a session, as in the real one.
    protocol: {},
    pages: {
      list: async () => [normalPage, privatePage],
      getActive: async () => active,
      getInfo: (pageId: number) =>
        [normalPage, privatePage].find((page) => page.pageId === pageId),
    },
    windows: { list: async () => [normalWindow, privateWindow] },
    observe: (pageId: number) => ({ snapshot: async () => `text ${pageId}` }),
    cdp: async () => ({
      groups: [
        { groupId: 'g1', windowId: 1, title: 'Work', tabIds: [11] },
        { groupId: 'g2', windowId: 2, title: 'Secret', tabIds: [22] },
      ],
    }),
  } as unknown as BrowserSession
}

describe('private tabs and windows', () => {
  it('keeps private tabs and windows out of an outside caller', async () => {
    const session = browserSession()
    const listed = await executeTool(tabs, { action: 'list' }, { session })
    expect(text(listed)).toContain('normal.example')
    expect(text(listed)).not.toContain('private.example')

    const active = await executeTool(tabs, { action: 'active' }, { session })
    // The normal tab in front, although the private window was used last.
    expect(text(active)).toContain('normal.example')

    const windowList = await executeTool(
      windows,
      { action: 'list' },
      { session },
    )
    expect(text(windowList)).toContain('Window 1')
    expect(text(windowList)).not.toContain('Window 2')
  })

  it('hides them from a chat started in a normal window', async () => {
    const session = browserSession()
    const ctx = { session, defaultWindowId: 1 }
    expect(
      text(await executeTool(tabs, { action: 'list' }, ctx)),
    ).not.toContain('private.example')
    expect(text(await executeTool(tabs, { action: 'active' }, ctx))).toContain(
      'normal.example',
    )
    expect(
      text(await executeTool(windows, { action: 'list' }, ctx)),
    ).not.toContain('Window 2')
  })

  it('shows a chat started in that private window its tabs and window', async () => {
    const session = browserSession()
    const ctx = { session, defaultWindowId: 2 }
    const listed = await executeTool(tabs, { action: 'list' }, ctx)
    expect(text(listed)).toContain('normal.example')
    expect(text(listed)).toContain('private.example')

    const active = await executeTool(tabs, { action: 'active' }, ctx)
    expect(text(active)).toContain('private.example')
    const windowList = await executeTool(windows, { action: 'list' }, ctx)
    expect(text(windowList)).toContain('Window 2')
  })

  const outside = { id: 'mcp:1', label: 'MCP client' }

  it('hides them from every tool that names a page, group or script', async () => {
    const session = browserSession()
    session.pages.resolveTabIds = async () => new Map([[11, 1]])
    const ctx = { session, caller: outside }
    const read = defineTool({
      name: 'read',
      description: '',
      input: z.object({ page: z.number() }).strict(),
      annotations: { readOnlyHint: true },
      handler: async (args) => textResult(`read ${args.page}`),
    })
    expect(text(await executeTool(read, { page: 1 }, ctx))).toBe('read 1')
    const refused = await executeTool(read, { page: 2 }, ctx)
    expect(refused.isError).toBe(true)
    expect(text(refused)).toContain('unknown page 2')

    const groups = text(await executeTool(tab_groups, { action: 'list' }, ctx))
    expect(groups).toContain('Work')
    expect(groups).not.toContain('Secret')

    const script = await withoutHiddenPages(ctx)
    expect((await script.pages.list()).map((page) => page.pageId)).toEqual([1])
    expect(script.pages.getInfo(2)).toBeUndefined()
    expect(await script.pages.getActive()).toBeNull()
    expect(await script.observe(1).snapshot()).toBe('text 1' as never)
    expect(() => script.observe(2)).toThrow('Unknown page 2')
  })

  it('hides them from a call without a caller and from raw commands', async () => {
    const session = browserSession()
    session.pages.getInfoByTarget = () => privatePage
    session.pages.getInfoBySession = (id) =>
      id === 'private-session' ? privatePage : normalPage
    const read = defineTool({
      name: 'read',
      description: '',
      input: z.object({ page: z.number() }).strict(),
      annotations: { readOnlyHint: true },
      handler: async (args) => textResult(`read ${args.page}`),
    })
    const refused = await executeTool(read, { page: 2 }, { session })
    expect(text(refused)).toContain('unknown page 2')

    const script = await withoutHiddenPages({ session, caller: outside })
    expect(script.pages.getInfoByTarget('private-target')).toBeUndefined()
    expect(() => script.observe(3)).toThrow('Unknown page 3')
    expect(() => script.protocol).toThrow('private window')
    // Looking at the object itself is no way in and no error.
    expect(Object.getOwnPropertyDescriptor(script, 'protocol')).toBeUndefined()
    expect(Object.keys(script)).not.toContain('protocol')
    expect(String(script)).toBe('[object Object]')
    await expect(script.cdp('Target.getTargets')).rejects.toThrow('private')
    await expect(script.cdp('Browser.getTabs')).rejects.toThrow('private')
    await expect(
      script.cdp('Runtime.evaluate', {}, 'private-session'),
    ).rejects.toThrow('Unknown session')
    await script.cdp('Runtime.evaluate', {}, 'normal-session')
    await script.cdp('Browser.createTab', { url: 'https://a.example' })
  })

  it('leaves scripts every command while no private tab is hidden', async () => {
    const session = browserSession(normalPage)
    session.pages.list = async () => [normalPage]
    const script = await withoutHiddenPages({ session, caller: outside })
    expect(script.protocol).toBeDefined()
    await script.cdp('Target.getTargets')

    // Not known is not the same as none.
    session.pages.list = async () => {
      throw new Error('not connected')
    }
    await expect(script.cdp('Target.getTargets')).rejects.toThrow('private')
  })

  it('never locks a chat out of a private tab it was given or opened', async () => {
    const moved = { ...privatePage, windowId: 9 }
    for (const caller of [
      { id: 'conversation:a', label: 'chat', grantedTabIds: [22] },
      { id: 'conversation:a', label: 'chat', contextTabId: 22 },
      { id: 'conversation:own', label: 'chat' },
    ]) {
      const session = browserSession(moved)
      session.pages.list = async () => [normalPage, moved]
      session.pages.getInfo = (id) => [normalPage, moved][id - 1]
      if (caller.id === 'conversation:own') {
        tabOwnershipOf(session).claim(22, caller)
      }
      // The window the chat started in is closed.
      const ctx = { session, caller, defaultWindowId: 2 }
      expect(text(await executeTool(tabs, { action: 'list' }, ctx))).toContain(
        'private.example',
      )
      expect(visibleToCaller(ctx, moved)).toBe(true)
    }
  })

  it('refuses to change a group in a private window by its id', async () => {
    const session = browserSession()
    session.pages.resolveTabIds = async () => new Map([[22, 2]])
    for (const caller of [undefined, outside]) {
      for (const args of [
        { action: 'update', color: 'red' },
        { action: 'close' },
        { action: 'create', pages: [1] },
      ]) {
        const result = await executeTool(
          tab_groups,
          { ...args, groupId: 'g2' },
          { session, ...(caller && { caller }) },
        )
        expect(result.isError).toBe(true)
        expect(text(result)).toContain('unknown group g2')
        expect(text(result)).not.toContain('Secret')
      }
    }
    // Its own window's chat, and the server for a group there, may.
    const own = await executeTool(
      tab_groups,
      { action: 'list' },
      { session, defaultWindowId: 2 },
    )
    expect(text(own)).toContain('Secret')
  })

  it('treats a private tab in a list of tabs to close as unknown', async () => {
    const ask = defineTool({
      name: 'ask_user',
      description: 'test',
      input: z.object({ close_pages: z.array(z.number()).optional() }),
      handler: async () => textResult('asked'),
    })
    const session = browserSession()
    const refused = await executeTool(ask, { close_pages: [1, 2] }, { session })
    expect(text(refused)).toContain('unknown page 2')
    const asked = await executeTool(ask, { close_pages: [1] }, { session })
    expect(text(asked)).toBe('asked')
  })
})
