import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import {
  abandonChallengeHandoff,
  beginChallengeHandoff,
  challengeHandoffOf,
  describeSolverState,
  handoffBlocksCall,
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
