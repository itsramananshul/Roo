import { beforeEach, describe, expect, it, mock } from 'bun:test'

mock.module('./sidePanelOpenStateStorage', () => ({
  sidePanelPerWindowStorage: { getValue: async () => false },
}))
const {
  openSidePanel,
  closeSidePanel,
  toggleSidePanel,
  preparePanelInFront,
  prepareTabSidePanel,
} = await import('./toggleSidePanel')
let opened: Set<number>
let activeTabId = 7
let options: Map<number | undefined, chrome.sidePanel.PanelOptions>
let calls: Array<{ action: string; tabId?: number }>
let tabs: number[]

/** As the browser does it: the panel in front goes along with any other tab's. */
function deregister(tabId: number) {
  if (!options.get(tabId)?.enabled) return
  options.delete(tabId)
  opened.delete(tabId)
  opened.delete(activeTabId)
}

beforeEach(() => {
  activeTabId = 7
  opened = new Set()
  options = new Map()
  calls = []
  tabs = [7, 8, 9]
  globalThis.chrome = {
    tabs: {
      get: async (id: number) => {
        if (!tabs.includes(id)) throw new Error('No tab with this id')
        return { id, windowId: 3, active: id === activeTabId }
      },
      query: async ({ active }: { active: boolean }) =>
        tabs
          .filter((id) => (id === activeTabId) === active)
          .map((id) => ({ id, windowId: 3, active })),
    },
    sidePanel: {
      getOptions: async ({ tabId }: { tabId: number }) =>
        options.get(tabId) ?? {},
      setOptions: async (value: chrome.sidePanel.PanelOptions) => {
        if (value.tabId !== undefined && value.enabled === false)
          deregister(value.tabId)
        options.set(value.tabId, value)
      },
      browserosIsOpen: async ({ tabId }: { tabId: number }) =>
        opened.has(tabId),
      browserosToggle: async ({
        tabId,
        open,
      }: {
        tabId: number
        open?: boolean
      }) => {
        // Custom close works for the active tab and is a no-op for background
        // tabs. Standard close below models its deferred active-tab animation.
        if (open === false) {
          calls.push({ action: 'native-close', tabId })
          if (tabId === activeTabId) opened.delete(tabId)
          return { opened: false }
        }
        expect(open).toBe(true)
        calls.push({ action: 'open', tabId })
        opened.add(tabId)
        return { opened: true }
      },
      close: async ({ tabId }: { tabId: number }) => {
        calls.push({ action: 'close', tabId })
        if (tabId !== activeTabId) opened.delete(tabId)
      },
    },
  } as unknown as typeof chrome
})

describe('tab-specific side panel controls', () => {
  it('registers a user-created tab without opening or inheriting a panel', async () => {
    await prepareTabSidePanel(7)
    expect(options.get(undefined)).toEqual({ enabled: false })
    expect(options.get(7)).toEqual({
      tabId: 7,
      path: 'sidepanel.html?tabId=7',
      enabled: true,
    })
    expect(calls).toEqual([])
  })

  it('closes background B without closing foreground A or disabling registration', async () => {
    await openSidePanel({ tabId: 7, windowId: 3 })
    await openSidePanel({ tabId: 8, windowId: 3 })
    expect(await toggleSidePanel({ tabId: 8, windowId: 3 })).toEqual({
      opened: false,
    })
    expect(opened).toEqual(new Set([7]))
    expect(options.get(8)?.enabled).toBe(true)
    await toggleSidePanel({ tabId: 8, windowId: 3 })
    expect(opened).toEqual(new Set([7, 8]))
  })

  it('keeps the originally captured target and serializes rapid toggles', async () => {
    const target = { tabId: 9, windowId: 4 }
    await Promise.all([toggleSidePanel(target), toggleSidePanel(target)])
    expect(calls).toEqual([
      { action: 'open', tabId: 9 },
      { action: 'native-close', tabId: 9 },
      { action: 'close', tabId: 9 },
    ])
    expect(opened.size).toBe(0)
  })

  it('clears the active tab before a tab switch can interrupt the close animation', async () => {
    opened.add(7)
    await closeSidePanel({ tabId: 7, windowId: 3 })
    activeTabId = 8
    expect(opened.has(7)).toBe(false)
  })

  it('explicit close uses the standard tab API', async () => {
    opened.add(42)
    await closeSidePanel({ tabId: 42, windowId: 4 })
    expect(calls).toEqual([
      { action: 'native-close', tabId: 42 },
      { action: 'close', tabId: 42 },
    ])
  })
})

describe('the panel in front when a tab behind it closes', () => {
  const activate = async (tabId: number) => {
    activeTabId = tabId
    await preparePanelInFront(tabId)
  }
  const registered = () => tabs.filter((id) => options.get(id)?.enabled)

  it('stays open, as a tab that was never in front is not registered', async () => {
    await activate(7)
    await openSidePanel({ tabId: 7, windowId: 3 })
    expect(registered()).toEqual([7])
    deregister(8)
    expect(opened).toEqual(new Set([7]))
  })

  it('stays open after the user was in the other tab', async () => {
    await activate(8)
    await activate(7)
    expect(registered()).toEqual([7])
    await openSidePanel({ tabId: 7, windowId: 3 })
    deregister(8)
    expect(opened).toEqual(new Set([7]))
  })

  it('keeps every open panel while it tidies up', async () => {
    await activate(7)
    await openSidePanel({ tabId: 7, windowId: 3 })
    await activate(8)
    await activate(9)
    expect(opened).toEqual(new Set([7]))
    expect(registered()).toEqual([7, 9])
    // Its panel shows again here: taking 9 back now would close it.
    await activate(7)
    expect(opened).toEqual(new Set([7]))
    expect(registered()).toEqual([7, 9])
    await activate(8)
    expect(registered()).toEqual([7, 8])
    expect(opened).toEqual(new Set([7]))
  })

  it('does not close a panel that opens at the same moment', async () => {
    await activate(8)
    activeTabId = 7
    await Promise.all([
      preparePanelInFront(7),
      openSidePanel({ tabId: 7, windowId: 3 }),
    ])
    expect(opened).toEqual(new Set([7]))
    activeTabId = 9
    await Promise.all([
      openSidePanel({ tabId: 9, windowId: 3 }),
      preparePanelInFront(9),
    ])
    expect(opened).toEqual(new Set([7, 9]))
  })

  it('has the tab ready again when the user comes back to it', async () => {
    await activate(8)
    await activate(7)
    await activate(8)
    expect(options.get(8)).toEqual({
      tabId: 8,
      path: 'sidepanel.html?tabId=8',
      enabled: true,
    })
  })

  it('goes on after a tab that closed meanwhile', async () => {
    await expect(preparePanelInFront(99)).rejects.toThrow()
    await activate(8)
    expect(registered()).toEqual([8])
  })
})

describe("Roo's own browser build", () => {
  it('uses rooToggle and rooIsOpen when the browser names them so', async () => {
    const used: string[] = []
    globalThis.chrome = {
      sidePanel: {
        getOptions: async () => ({}),
        setOptions: async () => {},
        rooIsOpen: async () => {
          used.push('rooIsOpen')
          return false
        },
        rooToggle: async ({ open }: { tabId: number; open: boolean }) => {
          used.push(`rooToggle:${open}`)
          return { opened: open }
        },
        close: async () => {},
      },
    } as unknown as typeof chrome

    expect(await toggleSidePanel({ tabId: 3, windowId: 1 })).toEqual({
      opened: true,
    })
    expect(used).toEqual(['rooIsOpen', 'rooToggle:true'])
  })
})
