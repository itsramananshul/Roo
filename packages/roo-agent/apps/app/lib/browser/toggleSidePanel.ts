import { ROO_BROWSER_EXTENSION_API } from '@roo/shared/constants/browser-interface'
import { sidePanelPerWindowStorage } from './sidePanelOpenStateStorage'

type PanelToggle = (options: {
  tabId: number
  open: boolean
}) => Promise<SidePanelToggleResult>
type PanelIsOpen = (options: { tabId: number }) => Promise<boolean>

/**
 * The browser's per-tab panel calls: rooToggle/rooIsOpen in Roo's own browser
 * build, browserosToggle/browserosIsOpen in the prebuilt browser.
 */
function panelToggle(options: { tabId: number; open: boolean }) {
  const sidePanel = chrome.sidePanel as unknown as Record<string, unknown>
  const toggle = (sidePanel[ROO_BROWSER_EXTENSION_API.SIDE_PANEL_TOGGLE] ??
    chrome.sidePanel.browserosToggle) as PanelToggle
  return toggle.call(chrome.sidePanel, options)
}

function panelIsOpen(options: { tabId: number }) {
  const sidePanel = chrome.sidePanel as unknown as Record<string, unknown>
  const isOpen = (sidePanel[ROO_BROWSER_EXTENSION_API.SIDE_PANEL_IS_OPEN] ??
    chrome.sidePanel.browserosIsOpen) as PanelIsOpen
  return isOpen.call(chrome.sidePanel, options)
}

export type SidePanelTarget = { tabId: number; windowId: number }
export type SidePanelToggleResult = { opened: boolean }

let initialization: Promise<void> | undefined
const operations = new Map<number, Promise<unknown>>()

/**
 * Panel visibility belongs to each tab. Disable the native global entry on every
 * worker startup (Chromium forgets options on extension reload). Storage version
 * migration separately resets the retired sharing preference once per profile.
 */
export function initializeSidePanelOptions(): Promise<void> {
  initialization ??= (async () => {
    await sidePanelPerWindowStorage.getValue()
    await chrome.sidePanel.setOptions({ enabled: false })
  })().catch((error) => {
    initialization = undefined
    throw error
  })
  return initialization
}

/**
 * Gives the native button and Alt+A the panel URL of the tab in front. They
 * register that tab themselves when they open its panel. No tab is registered
 * before: when a registered tab closes or is put to sleep, the browser closes
 * the panel of the tab in front with it, as both have the same key.
 */
export async function followTabInFront(): Promise<void> {
  await initializeSidePanelOptions()
  const { id: windowId } = await chrome.windows.getLastFocused()
  const [tab] = await chrome.tabs.query({ active: true, windowId })
  if (tab?.id === undefined) return
  await chrome.sidePanel.setOptions({
    path: panelPath(tab.id),
    enabled: false,
  })
}

function panelPath(tabId: number): string {
  return `sidepanel.html?tabId=${tabId}`
}

/** Registers the tab without opening its panel, which names its owner in the URL. */
export async function prepareTabSidePanel(tabId: number): Promise<void> {
  await initializeSidePanelOptions()
  const path = panelPath(tabId)
  const options = await chrome.sidePanel.getOptions({ tabId })
  if (options.path !== path || !options.enabled) {
    await chrome.sidePanel.setOptions({ tabId, path, enabled: true })
  }
}

/** Opens a captured target; never queries whichever tab became active meanwhile. */
export function openSidePanel(
  target: SidePanelTarget,
): Promise<SidePanelToggleResult> {
  return forTab(target.tabId, async () => {
    await prepareTabSidePanel(target.tabId)
    return panelToggle({ tabId: target.tabId, open: true })
  })
}

/**
 * The shipped APIs have complementary close behavior: custom close clears the
 * active entry immediately (before animation), while standard close clears a
 * background entry. Use both, without disabling the panel or guessing whether
 * its tab is still active after asynchronous calls.
 */
export function closeSidePanel(
  target: Pick<SidePanelTarget, 'tabId'> & Partial<SidePanelTarget>,
): Promise<SidePanelToggleResult> {
  return forTab(target.tabId, async () => {
    return closeTabPanel(target.tabId)
  })
}

/** Until the native toggle is fixed, use its correct state reader + explicit action. */
export function toggleSidePanel(
  target: SidePanelTarget,
): Promise<SidePanelToggleResult> {
  return forTab(target.tabId, async () => {
    await prepareTabSidePanel(target.tabId)
    if (await panelIsOpen({ tabId: target.tabId })) {
      return closeTabPanel(target.tabId)
    }
    return panelToggle({ tabId: target.tabId, open: true })
  })
}

/** Whether the tab's own panel is open. */
export function isSidePanelOpen(tabId: number): Promise<boolean> {
  return panelIsOpen({ tabId })
}

async function closeTabPanel(tabId: number): Promise<SidePanelToggleResult> {
  await panelToggle({ tabId, open: false })
  await chrome.sidePanel.close({ tabId })
  return { opened: false }
}

// Serialize extension actions per tab across asynchronous API calls. Native
// Alt+A executes outside this queue; its atomic implementation remains Chromium's.
function forTab<T>(tabId: number, action: () => Promise<T>): Promise<T> {
  const next = (operations.get(tabId) ?? Promise.resolve())
    .catch(() => undefined)
    .then(action)
  operations.set(tabId, next)
  void next
    .finally(() => {
      if (operations.get(tabId) === next) operations.delete(tabId)
    })
    .catch(() => undefined)
  return next
}
