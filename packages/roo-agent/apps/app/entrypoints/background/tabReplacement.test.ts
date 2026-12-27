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
