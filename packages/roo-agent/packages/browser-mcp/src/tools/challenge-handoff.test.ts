import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { pageAttentionNotes } from './challenge'
import {
  abandonChallengeHandoff,
  beginChallengeHandoff,
  challengeHandoffOf,
  describeSolverState,
  handoffBlocksCall,
  handoffBlocksCallAsync,
  markChallengeHandoffAnswered,
  noteUserAsked,
  settleChallengeHandoff,
} from './challenge-handoff'
import { executeTool } from './framework'
import { navigate } from './navigate'
import { windows } from './windows'

const detection = { provider: 'hCaptcha' as const, evidence: 'visible frame' }

describe('captcha hand-off solver state', () => {
  it('tracks solving, solved and unsolved', () => {
    const session = {}
    beginChallengeHandoff(session, 4, detection, 1_000)
    expect(
      describeSolverState(challengeHandoffOf(session, 4), 31_000),
    ).toContain('solving (handed to the user 30s ago)')
    settleChallengeHandoff(session, 4, null)
    expect(challengeHandoffOf(session, 4)?.state).toBe('solved')
    beginChallengeHandoff(session, 4, detection)
    settleChallengeHandoff(session, 4, detection)
    expect(describeSolverState(challengeHandoffOf(session, 4))).toContain(
      'unsolved',
    )
  })

  it('says not to ask again when the check still shows after Done', () => {
    const session = {}
    beginChallengeHandoff(session, 4, detection, 1_000)
    settleChallengeHandoff(session, 4, detection)
    const text = describeSolverState(challengeHandoffOf(session, 4))
    expect(text).toContain('unsolved')
    expect(text).toContain('Do not ask for the same thing again')
    expect(text).toContain('try another way or report it')
    expect(text).not.toMatch(/ask them again/i)
  })

  it('does not call a step without a check solved', () => {
    const session = {}
    beginChallengeHandoff(session, 4, { provider: 'takeover' })
    settleChallengeHandoff(session, 4, null)
    expect(describeSolverState(challengeHandoffOf(session, 4))).toBeNull()
    beginChallengeHandoff(session, 4, detection)
    settleChallengeHandoff(session, 4, null)
    expect(describeSolverState(challengeHandoffOf(session, 4))).toBe(
      'Solver state: solved.',
    )
  })

  it('says nothing about a check that was never handed over', () => {
    expect(describeSolverState(undefined)).toBeNull()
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

  it('refuses every tool that would act on or close the solving page', () => {
    const session = {
      pages: {
        getInfo: (pageId: number) =>
          pageId === 2 ? { pageId, groupId: 'g1', windowId: 7 } : { pageId },
      },
    }
    beginChallengeHandoff(session, 2, detection)
    for (const [tool, args] of [
      ['act', { page: 2, kind: 'click', ref: 'e1' }],
      ['computer', { page: 2, action: 'click', x: 1, y: 1 }],
      ['evaluate', { page: 2, code: '1+1' }],
      ['dialog', { page: 2, action: 'accept' }],
      ['download', { page: 2, ref: 'e1' }],
      ['popups', { action: 'close', page: 2 }],
      ['http_auth', { page: 2, url: 'https://x.test' }],
      ['performance', { page: 2, action: 'trace' }],
      ['network_route', { page: 2, action: 'add' }],
      ['network_route', { page: 2, action: 'offline' }],
      ['tab_groups', { action: 'ungroup', pages: [2] }],
      ['tab_groups', { action: 'update', groupId: 'g1' }],
      ['console', { page: 2, action: 'logpoint', file: 'app.js', line: 1 }],
      ['console', { page: 2, action: 'unlogpoint' }],
      ['cookies', { page: 2, action: 'delete', name: 'sid' }],
      ['emulate', { page: 2, action: 'set' }],
      ['dialog', { page: 2, action: 'accept' }],
      ['file_chooser', { page: 2, action: 'open' }],
      ['clipboard', { page: 2, action: 'paste' }],
      ['computer', { page: 2, action: 'click', x: 1, y: 1 }],
      ['webmcp', { page: 2, action: 'call', tool: 'save' }],
      ['totp_fill', { page: 2, code: '123456' }],
      ['web_read', { page: 2 }],
      ['web_read', { page: 2, dismissConsent: true }],
      ['point', { page: 2, action: 'ask', prompt: 'this one' }],
      ['point', { page: 2, action: 'wait' }],
    ] as Array<[string, Record<string, unknown>]>) {
      expect(
        handoffBlocksCall(session, tool, args),
        `${tool} ${JSON.stringify(args)}`,
      ).toContain('solving')
    }
    for (const [tool, args] of [
      ['snapshot', { page: 2 }],
      ['screenshot', { page: 2 }],
      ['find', { page: 2, query: 'Sign in' }],
      ['tabs', { action: 'focus', page: 2 }],
      ['popups', { action: 'list' }],
      ['performance', { page: 2, action: 'audit' }],
      ['performance', { page: 2, action: 'start' }],
      ['network_route', { page: 2, action: 'list' }],
      ['network_route', { page: 2, action: 'clear' }],
      ['tab_groups', { action: 'list' }],
      ['windows', { action: 'activate', windowId: 7 }],
      ['console', { page: 2, action: 'read' }],
      ['console', { page: 2, action: 'logpoints' }],
      ['cookies', { page: 2, action: 'list' }],
      ['emulate', { page: 2, action: 'status' }],
      ['dialog', { page: 2, action: 'list' }],
      ['file_chooser', { page: 2, action: 'status' }],
      ['clipboard', { page: 2, action: 'read' }],
      ['computer', { page: 2, action: 'screenshot' }],
      ['webmcp', { page: 2, action: 'list' }],
      ['crawl', { page: 2, url: 'https://c.example/' }],
      ['web_read', { page: 2, dismissConsent: false }],
      ['web_read', { url: 'https://example.com/' }],
      ['point', { page: 2, action: 'cancel' }],
    ] as Array<[string, Record<string, unknown>]>) {
      expect(
        handoffBlocksCall(session, tool, args),
        `${tool} ${JSON.stringify(args)}`,
      ).toBeNull()
    }
    abandonChallengeHandoff(session, 2)
  })

  it('stays locked across page loads until the user has answered', () => {
    let navigated: ((params: unknown) => void) | undefined
    let unsubscribed = 0
    const session = {
      onPageSessionEvent: (
        pageId: number,
        method: string,
        handler: (params: unknown) => void,
      ) => {
        if (pageId === 2 && method === 'Page.frameNavigated')
          navigated = handler
        return () => {
          unsubscribed++
        }
      },
    }
    beginChallengeHandoff(session, 2, detection)
    expect(handoffBlocksCall(session, 'navigate', { page: 2 })).toContain(
      'solving',
    )
    navigated?.({ frame: { id: 'sub', parentId: 'main' } })
    expect(challengeHandoffOf(session, 2)?.state).toBe('solving')
    // The login moves on to its password page.
    navigated?.({ frame: { id: 'main' } })
    expect(challengeHandoffOf(session, 2)?.state).toBe('solving')
    for (const [tool, args] of [
      ['navigate', { page: 2, url: 'https://elsewhere.test/' }],
      ['act', { page: 2, kind: 'click', ref: 'e1' }],
      ['tabs', { action: 'close', page: 2 }],
    ] as const)
      expect(handoffBlocksCall(session, tool, args)).toContain('solving')
    expect(unsubscribed).toBe(0)

    markChallengeHandoffAnswered(session, 2)
    expect(handoffBlocksCall(session, 'navigate', { page: 2 })).toBeNull()
    navigated?.({ frame: { id: 'main' } })
    expect(challengeHandoffOf(session, 2)).toBeUndefined()
    expect(unsubscribed).toBe(1)
  })

  it('forgets a settled hand-off when the tab loads another page', () => {
    for (const stillShowing of [null, detection]) {
      let navigated: ((params: unknown) => void) | undefined
      const session = {
        onPageSessionEvent: (
          _pageId: number,
          _method: string,
          handler: (params: unknown) => void,
        ) => {
          navigated = handler
          return () => {}
        },
      }
      beginChallengeHandoff(session, 2, detection)
      settleChallengeHandoff(session, 2, stillShowing)
      expect(challengeHandoffOf(session, 2)).toBeDefined()
      navigated?.({ frame: { id: 'main' } })
      expect(challengeHandoffOf(session, 2)).toBeUndefined()
    }
  })

  it('reports no old solved state for a check found later', async () => {
    const session = {
      pages: {
        getSession: async () => ({
          session: {
            Runtime: {
              evaluate: async () => ({
                result: {
                  value: {
                    title: 'Verify',
                    text: '',
                    frames: [
                      {
                        src: 'https://newassets.hcaptcha.com/captcha/v1/x',
                        visible: true,
                      },
                    ],
                    markers: [],
                  },
                },
              }),
            },
          },
          url: 'https://other-site.test/',
        }),
      },
    }
    beginChallengeHandoff(session, 2, detection, 1_000)
    settleChallengeHandoff(session, 2, null)
    const later = await pageAttentionNotes(
      session as unknown as BrowserSession,
      2,
      'https://other-site.test/',
    )
    expect(later.notes.join('\n')).toContain('Human verification detected')
    expect(later.notes.join('\n')).not.toContain('Solver state')
    expect(challengeHandoffOf(session, 2)).toBeUndefined()
  })

  it('keeps an unsolved state only for the same check', async () => {
    const hcaptcha = {
      pages: {
        getSession: async () => ({
          session: {
            Runtime: {
              evaluate: async () => ({
                result: {
                  value: {
                    title: 'Verify',
                    text: '',
                    frames: [
                      {
                        src: 'https://newassets.hcaptcha.com/captcha/v1/x',
                        visible: true,
                      },
                    ],
                    markers: [],
                  },
                },
              }),
            },
          },
        }),
      },
    }
    beginChallengeHandoff(hcaptcha, 2, detection, 1_000)
    settleChallengeHandoff(hcaptcha, 2, detection)
    noteUserAsked(hcaptcha, undefined, 2, ['https://old-site.test/'], true)
    const same = await pageAttentionNotes(
      hcaptcha as unknown as BrowserSession,
      2,
      'https://old-site.test/',
    )
    expect(same.notes.join('\n')).toContain('Solver state: unsolved')

    const turnstile = {
      pages: {
        getSession: async () => ({
          session: {
            Runtime: {
              evaluate: async () => ({
                result: {
                  value: {
                    title: 'Verify',
                    text: '',
                    frames: [
                      {
                        src: 'https://challenges.cloudflare.com/turnstile/v0/x',
                        visible: true,
                      },
                    ],
                    markers: [],
                  },
                },
              }),
            },
          },
        }),
      },
    }
    beginChallengeHandoff(turnstile, 2, detection, 1_000)
    settleChallengeHandoff(turnstile, 2, detection)
    const other = await pageAttentionNotes(
      turnstile as unknown as BrowserSession,
      2,
      'https://new-site.test/',
    )
    expect(other.notes.join('\n')).not.toContain('Solver state')
    expect(challengeHandoffOf(turnstile, 2)).toBeUndefined()
  })

  it('does not block after the user has answered the handoff', async () => {
    const broken = {
      pages: {
        getInfo: () => undefined,
        list: async () => {
          throw new Error('CDP busy')
        },
      },
    }
    beginChallengeHandoff(broken, 2, detection)
    markChallengeHandoffAnswered(broken, 2)
    expect(handoffBlocksCall(broken, 'run', { code: '1' })).toBeNull()
    expect(handoffBlocksCall(broken, 'navigate', { page: 2 })).toBeNull()
    expect(
      await handoffBlocksCallAsync(broken, 'windows', {
        action: 'close',
        windowId: 7,
      }),
    ).toBeNull()
    abandonChallengeHandoff(broken, 2)
  })

  it('stops a tab group or window close check when Stop comes during it', async () => {
    let releaseList: (pages: unknown[]) => void = () => {}
    let listed = 0
    let closed = false
    const session = {
      pages: {
        getInfo: () => undefined,
        list: () => {
          listed++
          return new Promise<unknown[]>((resolve) => {
            releaseList = resolve
          })
        },
        getSession: async () => ({ session: {} }),
      },
      windows: {
        close: async () => {
          closed = true
        },
      },
    }
    beginChallengeHandoff(session, 2, detection)
    const stop = new AbortController()
    const running = executeTool(
      windows,
      { action: 'close', windowId: 7 },
      { session: session as unknown as BrowserSession, signal: stop.signal },
    )
    for (let i = 0; i < 200 && listed === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1))
    }
    expect(listed).toBe(1)
    stop.abort()
    await expect(
      Promise.race([
        running,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('stop did not end the tool')), 500),
        ),
      ]),
    ).rejects.toMatchObject({ name: 'AbortError' })
    releaseList([{ pageId: 2, tabId: 22, windowId: 7 }])
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(closed).toBe(false)
    abandonChallengeHandoff(session, 2)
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
