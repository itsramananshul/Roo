/**
 * Test support for running many agents against one browser at once: a fake
 * BrowserSession whose shared, browser-wide state behaves like Chromium's
 * where concurrency matters.
 *
 *   - One front tab (`tabs show`/`activate` change it) and one tab registry.
 *   - Browser-wide download behaviour: a download's folder is read when the
 *     download finishes (Chromium settles it some time after it starts), so
 *     a call that swaps the folder mid-download moves another call's file.
 *   - One system clipboard; a clipboard write and the paste key press are
 *     separate async steps, so interleaved pastes can cross.
 *   - Per-page dialogs and popups recorded like PageUiTracker does.
 *
 * Every step yields to the event loop, so concurrent tool calls interleave the
 * way they would against a real browser.
 */

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { EXCLUDED_URL_PREFIXES } from '@roo/browser-core/core/connection'
import type { PendingDialog, PopupRecord } from '@roo/browser-core/core/page-ui'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { tabOwnershipOf } from '@roo/browser-core/core/tab-ownership'

export interface FakeTab {
  pageId: number
  tabId: number
  targetId: string
  url: string
  title: string
  windowId: number
  isActive: boolean
  isLoading: boolean
  loadProgress: number
  isPinned: boolean
}

interface FakeGroup {
  groupId: string
  title: string
  color: string
  collapsed: boolean
  tabIds: number[]
}

type Handler = (event: Record<string, unknown>) => void

interface FakeDownloadOptions {
  /** The frame inside the page that starts it, instead of the page itself. */
  frameId?: string
}

export interface MultiAgentBrowser {
  session: BrowserSession
  tabs: Map<number, FakeTab>
  /** Page id of the tab the user sees. */
  front(): number | undefined
  /** Every page brought to the front, in order. */
  activations: number[]
  /** Text each page's focused field holds (what pastes and typing produced). */
  fieldText: Map<number, string>
  clipboard: { text: string }
  /** Browser.setPermission calls and resets, in order. */
  permissionCalls: Array<Record<string, unknown>>
  /** Download behaviour changes, in order. */
  downloadBehavior: Array<Record<string, unknown>>
  /** Downloads that finished, with the folder Chromium saved each into. */
  savedDownloads: Array<{ guid: string; pageId: number; filePath: string }>
  /**
   * Opens a tab as the user would (unowned). An extension's page counts in its
   * window and group, but `pages.list` leaves it out.
   */
  openUserTab(url: string, windowId?: number): number
  /** A page opens a JavaScript dialog. */
  openDialog(pageId: number, message: string): void
  /** A page opens a popup tab (window.open). */
  openPopup(openerPageId: number, url: string): number
  /** A page starts a download (e.g. after a click the agent made). */
  startDownload(
    pageId: number,
    filename: string,
    options?: FakeDownloadOptions,
  ): string
  closedWindows: number[]
  /** Where the browser saves the user's downloads; files are written there. */
  userFolder: string | undefined
}

const isExcluded = (url: string) =>
  EXCLUDED_URL_PREFIXES.some((prefix) => url.startsWith(prefix))

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

export function createMultiAgentBrowser(): MultiAgentBrowser {
  const tabs = new Map<number, FakeTab>()
  const handlers = new Map<string, Handler[]>()
  const dialogs = new Map<number, PendingDialog>()
  const dialogListeners = new Map<number, Set<(d: PendingDialog) => void>>()
  const popups: PopupRecord[] = []
  const groups = new Map<string, FakeGroup>()
  const fieldText = new Map<number, string>()
  const clipboard = { text: '' }
  const activations: number[] = []
  const permissionCalls: Array<Record<string, unknown>> = []
  const downloadBehavior: Array<Record<string, unknown>> = []
  const savedDownloads: MultiAgentBrowser['savedDownloads'] = []
  const closedWindows: number[] = []
  let behavior: { behavior: string; downloadPath?: string } = {
    behavior: 'default',
  }
  let nextPage = 1
  let nextTab = 100
  let nextGroup = 1
  let nextGuid = 1
  let popupSeq = 1
  let frontPage: number | undefined

  const fire = (event: string, payload: Record<string, unknown>) => {
    for (const handler of handlers.get(event) ?? []) handler(payload)
  }

  const addTab = (url: string, windowId = 1): FakeTab => {
    const pageId = nextPage++
    const tab: FakeTab = {
      pageId,
      tabId: nextTab++,
      targetId: `target-${pageId}`,
      url,
      title: url,
      windowId,
      isActive: false,
      isLoading: false,
      loadProgress: 1,
      isPinned: false,
    }
    tabs.set(pageId, tab)
    return tab
  }

  const closeTab = (pageId: number) => {
    const tab = tabs.get(pageId)
    if (!tab) return
    tabs.delete(pageId)
    for (const group of groups.values()) {
      group.tabIds = group.tabIds.filter((id) => id !== tab.tabId)
    }
    if (frontPage === pageId) frontPage = undefined
  }

  const byTab = (tabId: number) =>
    [...tabs.values()].find((tab) => tab.tabId === tabId)

  const requireTab = (pageId: number) => {
    const tab = tabs.get(pageId)
    if (!tab) throw new Error(`Unknown page ${pageId}.`)
    return tab
  }

  const evaluate = async (pageId: number, expression: string) => {
    await tick()
    const tab = requireTab(pageId)
    if (expression === 'document.hasFocus()') return true
    if (expression.includes('isSecureContext')) return true
    if (expression === 'location.origin') return new URL(tab.url).origin
    if (expression.includes('document.readyState')) {
      return { readyState: 'complete', url: tab.url }
    }
    if (expression.includes('navigator.permissions.query')) return 'granted'
    if (expression.startsWith('navigator.clipboard.writeText(')) {
      const json = expression.slice(
        'navigator.clipboard.writeText('.length,
        expression.indexOf(').then('),
      )
      await tick()
      clipboard.text = JSON.parse(json) as string
      return true
    }
    if (expression === 'navigator.clipboard.readText()') return clipboard.text
    if (expression.includes('document.activeElement')) {
      return fieldText.get(pageId) ?? ''
    }
    return undefined
  }

  const pageSession = (pageId: number) => ({
    Emulation: { setFocusEmulationEnabled: async () => {} },
    Page: { setWebLifecycleState: async () => {} },
    Runtime: {
      evaluate: async (params: { expression: string }) => ({
        result: { value: await evaluate(pageId, params.expression) },
      }),
    },
    Input: {
      dispatchKeyEvent: async (params: {
        type: string
        commands?: string[]
      }) => {
        await tick()
        if (
          params.type === 'rawKeyDown' &&
          params.commands?.includes('paste')
        ) {
          // The paste reads whatever is on the clipboard *now*.
          await tick()
          fieldText.set(pageId, (fieldText.get(pageId) ?? '') + clipboard.text)
        }
      },
      insertText: async (params: { text: string }) => {
        fieldText.set(pageId, (fieldText.get(pageId) ?? '') + params.text)
      },
    },
  })

  let userFolder: string | undefined
  const frames = new Map<string, FakeTab>()
  /** The tab each download began in. */
  const starters = new Map<string, number>()

  const startDownload = (
    pageId: number,
    filename: string,
    options: FakeDownloadOptions = {},
  ) => {
    const tab = requireTab(pageId)
    const guid = `dl-${nextGuid++}`
    if (options.frameId) frames.set(options.frameId, tab)
    starters.set(guid, tab.tabId)
    fire('downloadWillBegin', {
      guid,
      frameId: options.frameId ?? tab.targetId,
      url: `${tab.url}/${filename}`,
      suggestedFilename: filename,
    })
    // Chromium settles the folder some time after the download begins, and
    // finishes later still.
    setTimeout(() => {
      const folder =
        (behavior.behavior === 'allow' ||
          behavior.behavior === 'allowAndName') &&
        behavior.downloadPath
          ? behavior.downloadPath
          : (userFolder ?? '/Users/user/Downloads')
      const filePath = join(folder, filename)
      if (userFolder) writeFileSync(filePath, guid)
      savedDownloads.push({ guid, pageId, filePath })
      fire('downloadProgress', {
        guid,
        state: 'completed',
        receivedBytes: 10,
        totalBytes: 10,
        filePath,
      })
    }, 5)
    return guid
  }

  const openPopup = (openerPageId: number, url: string) => {
    const opener = requireTab(openerPageId)
    const tab = addTab(url, opener.windowId)
    popups.push({
      seq: popupSeq++,
      at: Date.now(),
      openerPageId,
      openerTargetId: opener.targetId,
      targetId: tab.targetId,
      url,
    })
    return tab.pageId
  }

  const pageUi = {
    supported: true,
    pendingDialogs: () => [...dialogs.values()],
    pendingDialog: (pageId: number) => dialogs.get(pageId),
    clearDialog: (pageId: number) => {
      dialogs.delete(pageId)
    },
    onDialog: (pageId: number, listener: (d: PendingDialog) => void) => {
      const set = dialogListeners.get(pageId) ?? new Set()
      set.add(listener)
      dialogListeners.set(pageId, set)
      return () => set.delete(listener)
    },
    recentPopups: () => [...popups],
    popupCursor: () => popupSeq,
    popupsSince: (cursor: number) => popups.filter((p) => p.seq >= cursor),
    ensureTargetDiscovery: async () => {},
    isChooserArmed: () => false,
    setChooserArmed: () => {},
    pendingFileChooser: () => undefined,
  }

  const protocol = {
    Browser: {
      on: (event: string, handler: Handler) => {
        handlers.set(event, [...(handlers.get(event) ?? []), handler])
      },
      setDownloadBehavior: async (params: {
        behavior: string
        downloadPath?: string
      }) => {
        await tick()
        behavior = params
        downloadBehavior.push({ ...params })
      },
      cancelDownload: async () => {},
      setPermission: async (params: Record<string, unknown>) => {
        permissionCalls.push({ op: 'set', ...params })
      },
      resetPermissions: async () => {
        permissionCalls.push({ op: 'reset' })
      },
    },
  }

  const pages = {
    list: async () => {
      await tick()
      return [...tabs.values()]
        .filter((tab) => !isExcluded(tab.url))
        .map((tab) => ({ ...tab, isActive: tab.pageId === frontPage }))
        .sort((a, b) => a.pageId - b.pageId)
    },
    getInfo: (pageId: number) => tabs.get(pageId),
    getTabId: (pageId: number) => tabs.get(pageId)?.tabId,
    getInfoByTarget: (targetId: string) =>
      [...tabs.values()].find((tab) => tab.targetId === targetId),
    getActive: async () =>
      frontPage === undefined ? null : (tabs.get(frontPage) ?? null),
    refresh: async (pageId: number) => tabs.get(pageId),
    resolveTabIds: async (tabIds: number[]) => {
      const map = new Map<number, number>()
      for (const tabId of tabIds) {
        const tab = byTab(tabId)
        if (tab) map.set(tabId, tab.pageId)
      }
      return map
    },
    getSession: async (pageId: number) => {
      await tick()
      const tab = requireTab(pageId)
      return {
        targetId: tab.targetId,
        sessionId: `session-${pageId}`,
        session: pageSession(pageId),
        url: tab.url,
      }
    },
    newPage: async (
      url: string,
      opts?: { windowId?: number; onCreated?: (tabId: number) => void },
    ) => {
      await tick()
      const tab = addTab(url, opts?.windowId ?? 1)
      opts?.onCreated?.(tab.tabId)
      await tick()
      return tab.pageId
    },
    close: async (pageId: number) => {
      requireTab(pageId)
      await tick()
      closeTab(pageId)
    },
    activate: async (pageId: number) => {
      const tab = requireTab(pageId)
      await tick()
      frontPage = pageId
      activations.push(pageId)
      return tab
    },
  }

  const windows = {
    list: async () => {
      const ids = [...new Set([...tabs.values()].map((tab) => tab.windowId))]
      return ids.map((windowId) => ({
        windowId,
        windowType: 'normal',
        tabCount: [...tabs.values()].filter((t) => t.windowId === windowId)
          .length,
        isActive: windowId === tabs.get(frontPage ?? -1)?.windowId,
      }))
    },
    // Chromium opens a new window with one tab in it, in front.
    create: async () => {
      const { tabId } = addTab('chrome://newtab/', 99)
      return {
        windowId: 99,
        windowType: 'normal',
        tabCount: 1,
        activeTabId: tabId,
      }
    },
    close: async (windowId: number) => {
      closedWindows.push(windowId)
      for (const tab of [...tabs.values()]) {
        if (tab.windowId === windowId) closeTab(tab.pageId)
      }
    },
    activate: async () => {},
  }

  const cdp = async (method: string, params: Record<string, unknown> = {}) => {
    await tick()
    switch (method) {
      case 'Browser.getTabGroups':
        return { groups: [...groups.values()] }
      case 'Browser.createTabGroup': {
        const group: FakeGroup = {
          groupId: `group-${nextGroup++}`,
          title: String(params.title ?? ''),
          color: 'grey',
          collapsed: false,
          tabIds: [...(params.tabIds as number[])],
        }
        groups.set(group.groupId, group)
        return { group }
      }
      case 'Browser.addTabsToGroup': {
        const group = groups.get(String(params.groupId))
        if (!group) throw new Error('No group')
        group.tabIds.push(...(params.tabIds as number[]))
        return { group }
      }
      case 'Browser.updateTabGroup': {
        const group = groups.get(String(params.groupId))
        if (!group) throw new Error('No group')
        Object.assign(group, params)
        return { group }
      }
      case 'Browser.closeTabGroup': {
        const group = groups.get(String(params.groupId))
        for (const tabId of group?.tabIds ?? []) {
          const tab = byTab(tabId)
          if (tab) closeTab(tab.pageId)
        }
        groups.delete(String(params.groupId))
        return {}
      }
      case 'Browser.removeTabsFromGroup':
        return {}
      default:
        throw new Error(`fake cdp: ${method} not supported`)
    }
  }

  /** A ref or key `popup:<url>` stands for one that opens that tab. */
  const openNamedPopup = async (pageId: number, name: string) => {
    await tick()
    requireTab(pageId)
    if (name.startsWith('popup:')) openPopup(pageId, name.slice(6))
  }

  const session: BrowserSession = {
    protocol,
    connectionEpoch: () => 0,
    /** Here whoever a tab belongs to has caused every download in it. */
    downloadCauses: {
      causeOf: async (guid: string) => {
        const owner = tabOwnershipOf(session).get(starters.get(guid) ?? -1)
        return owner ? { by: 'agent', agentId: owner.ownerId } : { by: 'user' }
      },
    },
    pageOfFrame: async (frameId: string) => {
      const tab = frames.get(frameId)
      return tab && { targetId: tab.targetId, tabId: tab.tabId }
    },
    pages,
    windows,
    pageUi,
    cdp,
    nav: (pageId: number) => ({
      goto: async (url: string) => {
        await tick()
        const tab = requireTab(pageId)
        tab.url = url
        tab.title = url
        await tick()
        return { complete: true, readyState: 'complete', url }
      },
    }),
    observe: (pageId: number) => ({
      snapshot: async () => {
        await tick()
        return { text: `page ${pageId} shows ${requireTab(pageId).url}` }
      },
    }),
    input: (pageId: number) => ({
      click: async (ref: string) => {
        await openNamedPopup(pageId, ref)
        if (ref.startsWith('download:')) {
          startDownload(pageId, ref.slice('download:'.length))
        }
        // The site takes a moment before it sends the file.
        if (ref.startsWith('slow-download:')) {
          setTimeout(
            () => startDownload(pageId, ref.slice('slow-download:'.length)),
            60,
          )
        }
      },
      fill: (ref: string) => openNamedPopup(pageId, ref),
      fillCode: async (ref: string) => {
        await openNamedPopup(pageId, ref)
        return 'filled'
      },
      originOf: async () => new URL(tabs.get(pageId)?.url ?? '').origin,
      press: (key: string) => openNamedPopup(pageId, key),
      focus: async () => {},
      handleDialog: async () => {
        await tick()
        requireTab(pageId)
      },
    }),
  } as unknown as BrowserSession

  return {
    session,
    tabs,
    front: () => frontPage,
    activations,
    fieldText,
    clipboard,
    permissionCalls,
    downloadBehavior,
    savedDownloads,
    closedWindows,
    get userFolder() {
      return userFolder
    },
    set userFolder(folder) {
      userFolder = folder
    },
    openUserTab: (url, windowId) => addTab(url, windowId).pageId,
    openDialog: (pageId, message) => {
      const tab = requireTab(pageId)
      const dialog: PendingDialog = {
        pageId,
        type: 'confirm',
        message,
        url: tab.url,
        hasBrowserHandler: false,
        openedAt: Date.now(),
      }
      dialogs.set(pageId, dialog)
      for (const listener of dialogListeners.get(pageId) ?? []) listener(dialog)
    },
    openPopup,
    startDownload,
  }
}
