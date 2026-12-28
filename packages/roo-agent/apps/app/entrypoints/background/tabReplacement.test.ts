import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'

const backgroundSource = readFileSync(
  new URL('./index.ts', import.meta.url),
  'utf8',
)

describe('background tab replacement handling', () => {
  it('moves the remembered chat and routing to the new tab', () => {
    expect(backgroundSource).toContain('chrome.tabs.onReplaced.addListener')
    expect(backgroundSource).toContain(
      'moveConversationForTab(removedTabId, addedTabId)',
    )
    expect(backgroundSource).toContain('replaceTab(addedTabId, removedTabId)')
  })

  it('moves the unsent message, and forgets it when the tab closes', () => {
    expect(backgroundSource).toContain(
      'movePanelDraft(removedTabId, addedTabId)',
    )
    const onRemoved = backgroundSource.slice(
      backgroundSource.indexOf('chrome.tabs.onRemoved.addListener'),
    )
    expect(onRemoved.slice(0, 200)).toContain('removePanelDraft(tabId)')
  })
})

describe('background panel registration', () => {
  const listener = (event: string) => {
    const start = backgroundSource.indexOf(`${event}.addListener`)
    return backgroundSource.slice(
      start,
      backgroundSource.indexOf('\n  })', start),
    )
  }

  it('is left to the tabs whose panel opens', () => {
    expect(backgroundSource.match(/prepareTabSidePanel\(/g)).toHaveLength(1)
    expect(listener('chrome.sidePanel.onOpened?')).toContain(
      'prepareTabSidePanel(info.tabId)',
    )
  })

  it('names the tab in front whenever that changes', () => {
    for (const event of [
      'chrome.tabs.onActivated',
      'chrome.tabs.onReplaced',
      'chrome.windows.onFocusChanged',
    ])
      expect(listener(event)).toContain('nameTabInFront()')
  })
})

describe('background panel close handling', () => {
  it('tells the broker of a close at once, without a delay of its own', () => {
    const listener = backgroundSource.slice(
      backgroundSource.indexOf('chrome.sidePanel.onClosed'),
      backgroundSource.indexOf('Capabilities.initialize()'),
    )
    expect(listener).toContain('notePanelClosing(info.tabId, info.windowId)')
    expect(listener).not.toContain('setTimeout')
  })
})
