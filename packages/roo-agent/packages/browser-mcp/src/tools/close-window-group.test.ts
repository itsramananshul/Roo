import { describe, expect, it } from 'bun:test'
import type { PendingDialog } from '@roo/browser-core/core/page-ui'
import type { PageInfo } from '@roo/browser-core/core/pages'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { executeTool, type ToolResult } from './framework'
import { tab_groups } from './tab-groups'
import { windows } from './windows'

const textOf = (result: ToolResult) =>
  result.content
    .map((item) => (item.type === 'text' ? item.text : ''))
    .join('\n')

function formBrowser() {
  let open = true
  let dialog: PendingDialog | undefined
  const page: PageInfo = {
    pageId: 7,
    targetId: 'target-7',
    tabId: 70,
    url: 'https://form.example/',
    title: 'Form',
    isActive: true,
    isLoading: false,
    loadProgress: 1,
    isPinned: false,
    windowId: 1,
    groupId: 'g1',
  }
  const openLeaveDialog = () => {
    dialog = {
      pageId: 7,
      type: 'beforeunload',
      message: '',
      url: page.url,
      hasBrowserHandler: false,
      openedAt: Date.now(),
    }
  }
  const session = {
    pageUi: {
      supported: true,
      pendingDialog: () => dialog,
      pendingDialogs: () => (dialog ? [dialog] : []),
    },
    pages: {
      list: async () => (open ? [page] : []),
      getInfo: () => (open ? page : undefined),
      getSession: async () => ({ session: {} }),
    },
    windows: {
      list: async () => [
        {
          windowId: 1,
          windowType: 'normal',
          bounds: {},
          isActive: true,
          isVisible: true,
          tabCount: 1,
        },
      ],
      close: async () => {
        openLeaveDialog()
      },
    },
    cdp: async (method: string) => {
      if (method === 'Browser.getTabGroups') {
        return { groups: [] }
      }
      if (method === 'Browser.closeTabGroup') openLeaveDialog()
      return {}
    },
  } as unknown as BrowserSession
  return { session, closePage: () => (open = false) }
}

describe('closing a window or group that asks "Leave site?"', () => {
  it('says the window is still open and points at the dialog', async () => {
    const b = formBrowser()
    const result = await executeTool(
      windows,
      { action: 'close', windowId: 1 },
      { session: b.session },
    )
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('window 1 is still open')
    expect(textOf(result)).toContain('dialog')
  })

  it('says the group is still open and points at the dialog', async () => {
    const b = formBrowser()
    const result = await executeTool(
      tab_groups,
      { action: 'close', groupId: 'g1' },
      { session: b.session },
    )
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('group g1 is still open')
    expect(textOf(result)).toContain('dialog')
  })

  it('does not report a close when the open pages cannot be listed', async () => {
    const b = formBrowser()
    b.session.windows.close = async () => {}
    const list = b.session.pages.list
    let calls = 0
    ;(b.session.pages as { list: () => Promise<PageInfo[]> }).list =
      async () => {
        calls += 1
        if (calls === 1) return list()
        throw new Error('CDP busy')
      }
    const result = await executeTool(
      windows,
      { action: 'close', windowId: 1 },
      { session: b.session },
    )
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('window 1 is still open')
  })
})
