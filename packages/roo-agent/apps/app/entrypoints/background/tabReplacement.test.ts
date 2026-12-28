import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'

const backgroundSource = readFileSync(
  new URL('./index.ts', import.meta.url),
  'utf8',
)

describe('background tab replacement handling', () => {
  it('prepares the new tab, moves its remembered chat and routing', () => {
    expect(backgroundSource).toContain('chrome.tabs.onReplaced.addListener')
    expect(backgroundSource).toContain('preparePanel(addedTabId)')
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
  it('is for the tab in front only', () => {
    expect(backgroundSource).toContain('chrome.tabs.query({ active: true })')
    const listener = (event: string) => {
      const start = backgroundSource.indexOf(`${event}.addListener`)
      return backgroundSource.slice(start, start + 200)
    }
    expect(listener('chrome.tabs.onCreated')).toContain(
      'if (!tab.active) return',
    )
    expect(listener('chrome.tabs.onActivated')).toContain('preparePanel(tabId)')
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
