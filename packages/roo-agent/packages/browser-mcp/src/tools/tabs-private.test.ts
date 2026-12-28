import { describe, expect, it } from 'bun:test'
import type { PageInfo } from '@roo/browser-core/core/pages'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { WindowInfo } from '@roo/browser-core/core/windows'
import { executeTool, type ToolResult } from './framework'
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
  isActive: false,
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
    pages: {
      list: async () => [normalPage, privatePage],
      getActive: async () => active,
      getInfo: (pageId: number) =>
        [normalPage, privatePage].find((page) => page.pageId === pageId),
    },
    windows: { list: async () => [normalWindow, privateWindow] },
  } as unknown as BrowserSession
}

describe('private tabs and windows', () => {
  it('keeps private tabs and windows out of an outside caller', async () => {
    const session = browserSession()
    const listed = await executeTool(tabs, { action: 'list' }, { session })
    expect(text(listed)).toContain('normal.example')
    expect(text(listed)).not.toContain('private.example')

    const active = await executeTool(tabs, { action: 'active' }, { session })
    expect(active.isError).toBe(true)
    expect(text(active)).not.toContain('private.example')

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
    expect((await executeTool(tabs, { action: 'active' }, ctx)).isError).toBe(
      true,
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
})
