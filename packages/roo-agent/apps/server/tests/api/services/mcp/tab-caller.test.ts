import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import {
  conversationCaller,
  conversationIdOfOwner,
  grantedTabIds,
} from '../../../../src/api/services/mcp/tab-caller'

const session = {
  pages: { getTabId: (pageId: number) => (pageId === 7 ? 707 : undefined) },
} as unknown as Pick<BrowserSession, 'pages'>

describe('tab caller', () => {
  it('grants the active tab and attached tabs, preferring resolved page ids', () => {
    expect(
      grantedTabIds(session, {
        activeTab: { id: 7, pageId: 7 },
        selectedTabs: [{ id: 55 }, { id: 707, pageId: 7 }],
      }),
    ).toEqual([707, 55])
    expect(grantedTabIds(session, undefined)).toEqual([])
  })

  it('round-trips the conversation owner id', () => {
    const caller = conversationCaller({
      session,
      conversationId: 'c1',
      browserContext: undefined,
    })
    expect(caller.id).toBe('conversation:c1')
    expect(conversationIdOfOwner(caller.id)).toBe('c1')
    expect(conversationIdOfOwner('mcp:abc')).toBeUndefined()
  })
})
