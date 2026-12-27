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
