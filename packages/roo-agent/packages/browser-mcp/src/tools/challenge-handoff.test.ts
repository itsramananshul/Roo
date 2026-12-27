import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import {
  abandonChallengeHandoff,
  beginChallengeHandoff,
  challengeHandoffOf,
  describeSolverState,
  handoffBlocksCall,
  handoffBlocksCallAsync,
  settleChallengeHandoff,
} from './challenge-handoff'
import { executeTool } from './framework'
import { navigate } from './navigate'

const detection = { provider: 'hCaptcha' as const, evidence: 'visible frame' }

describe('captcha hand-off solver state', () => {
  it('tracks solving, solved and unsolved', () => {
    const session = {}
    beginChallengeHandoff(session, 4, detection, 1_000)
    expect(
      describeSolverState(challengeHandoffOf(session, 4), true, 31_000),
    ).toContain('solving (handed to the user 30s ago)')
    settleChallengeHandoff(session, 4, null)
    expect(challengeHandoffOf(session, 4)?.state).toBe('solved')
    beginChallengeHandoff(session, 4, detection)
    settleChallengeHandoff(session, 4, detection)
    expect(describeSolverState(challengeHandoffOf(session, 4), true)).toContain(
      'unsolved',
    )
  })

  it('reports unavailable in an unattended run', () => {
    expect(describeSolverState(undefined, false)).toContain('unavailable')
    expect(describeSolverState(undefined, undefined)).toBeNull()
  })

  it('refuses navigation, close and offline only while solving', () => {
    const session = {}
    beginChallengeHandoff(session, 2, detection)
    expect(
      handoffBlocksCall(session, 'navigate', { page: 2, action: 'reload' }),
    ).toContain('solving')
    expect(
      handoffBlocksCall(session, 'tabs', { page: 2, action: 'close' }),
    ).toContain('solving')
    expect(
      handoffBlocksCall(session, 'tabs', { page: 2, action: 'focus' }),
    ).toBeNull()
    expect(handoffBlocksCall(session, 'snapshot', { page: 2 })).toBeNull()
    expect(handoffBlocksCall(session, 'navigate', { page: 3 })).toBeNull()
    abandonChallengeHandoff(session, 2)
    expect(handoffBlocksCall(session, 'navigate', { page: 2 })).toBeNull()
  })

  it('refuses closing several tabs, a group or a window holding the solving page', async () => {
    const session = {
      pages: {
        getInfo: (pageId: number) =>
          pageId === 2 ? { pageId, groupId: 'g1', windowId: 7 } : { pageId },
      },
    }
    beginChallengeHandoff(session, 2, detection)
    expect(
      handoffBlocksCall(session, 'tabs', { action: 'close', pages: [1, 2] }),
    ).toContain('solving')
    expect(
      handoffBlocksCall(session, 'tabs', { action: 'close', pages: [1] }),
    ).toBeNull()
    expect(
      handoffBlocksCall(session, 'tab_groups', {
        action: 'close',
        groupId: 'g1',
      }),
    ).toContain('solving')
    expect(
      handoffBlocksCall(session, 'tab_groups', {
        action: 'close',
        groupId: 'other',
      }),
    ).toBeNull()
    expect(
      handoffBlocksCall(session, 'windows', { action: 'close', windowId: 7 }),
    ).toContain('solving')
    expect(
      handoffBlocksCall(session, 'windows', { action: 'close', windowId: 8 }),
    ).toBeNull()

    const late = {
      pages: {
        list: async () => [{ pageId: 2, tabId: 22, windowId: 7 }],
        resolveTabIds: async (tabIds: number[]) =>
          new Map(tabIds.filter((id) => id === 22).map((id) => [id, 2])),
      },
      cdp: async () => ({ groups: [{ groupId: 'g1', tabIds: [22] }] }),
    }
    beginChallengeHandoff(late, 2, detection)
    expect(
      await handoffBlocksCallAsync(late, 'tab_groups', {
        action: 'close',
        groupId: 'g1',
      }),
    ).toContain('solving')
    expect(
      await handoffBlocksCallAsync(late, 'windows', {
        action: 'close',
        windowId: 7,
      }),
    ).toContain('solving')
    expect(
      await handoffBlocksCallAsync(late, 'tab_groups', {
        action: 'close',
        groupId: 'other',
      }),
    ).toBeNull()
  })

  it('refuses a group or window close when the pages cannot be checked', async () => {
    const broken = {
      pages: {
        list: async () => {
          throw new Error('CDP busy')
        },
        resolveTabIds: async () => {
          throw new Error('CDP busy')
        },
      },
      cdp: async () => {
        throw new Error('CDP busy')
      },
    }
    beginChallengeHandoff(broken, 2, detection)
    expect(
      await handoffBlocksCallAsync(broken, 'tab_groups', {
        action: 'close',
        groupId: 'g1',
      }),
    ).toContain('could not check')
    expect(
      await handoffBlocksCallAsync(broken, 'windows', {
        action: 'close',
        windowId: 7,
      }),
    ).toContain('could not check')
    abandonChallengeHandoff(broken, 2)
    expect(
      await handoffBlocksCallAsync(broken, 'tab_groups', {
        action: 'close',
        groupId: 'g1',
      }),
    ).toBeNull()
  })

  it('stops navigate before it touches the page', async () => {
    let navigated = false
    const session = {
      protocol: {},
      nav: () => {
        navigated = true
        throw new Error('should not navigate')
      },
    } as unknown as BrowserSession
    beginChallengeHandoff(session, 9, detection)
    const result = await executeTool(
      navigate,
      { page: 9, url: 'https://x.test' },
      { session },
    )
    expect(result.isError).toBe(true)
    expect(navigated).toBe(false)
    abandonChallengeHandoff(session, 9)
  })
})
