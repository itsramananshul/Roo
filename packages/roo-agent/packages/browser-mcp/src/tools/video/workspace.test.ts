import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import type { ToolContext } from '../framework'
import type { MediaItem } from './media'
import { MUTE_MEDIA_SCRIPT } from './page-scripts'
import { VideoWorkspace } from './workspace'

const VIDEO: MediaItem = {
  index: 0,
  tag: 'video',
  title: '',
  src: 'https://example.com/talk.mp4',
  source: 'url',
  drm: false,
  duration: 600,
  currentTime: 12,
  paused: false,
  ended: false,
  muted: false,
  playbackRate: 1,
  readyState: 4,
  networkState: 1,
  videoWidth: 1280,
  videoHeight: 720,
  rect: { x: 0, y: 0, width: 640, height: 360 },
  tracks: [],
}

/**
 * A browser with the user's tab (page 1) and room for one hidden copy
 * (page 7). Every page answers like a loaded page with VIDEO on it.
 */
function browser(input: {
  shown: boolean
  failNewPage?: boolean
  /** What the page shows each time it is read, user's tab or copy. */
  media?: (where: 'user' | 'copy') => Partial<MediaItem>
  onNavigate?: (pageId: number, url: string) => Promise<unknown> | unknown
}) {
  const log: string[] = []
  const canceled: string[] = []
  const behaviorCalls: Array<{ behavior?: string; eventsEnabled?: boolean }> =
    []
  const pageBehaviors: string[] = []
  const handlers = new Map<
    string,
    Array<(event: Record<string, unknown>) => void>
  >()
  const fire = (event: string, payload: Record<string, unknown>) => {
    for (const handler of [...(handlers.get(event) ?? [])]) handler(payload)
  }
  const protocol = {
    Browser: {
      on: (
        event: string,
        handler: (payload: Record<string, unknown>) => void,
      ) => {
        handlers.set(event, [...(handlers.get(event) ?? []), handler])
        return () => {
          handlers.set(
            event,
            (handlers.get(event) ?? []).filter((item) => item !== handler),
          )
        }
      },
      setDownloadBehavior: async (params: {
        behavior?: string
        eventsEnabled?: boolean
      }) => {
        behaviorCalls.push(params)
      },
      cancelDownload: async ({ guid }: { guid: string }) => {
        canceled.push(guid)
      },
    },
  }
  const pageSession = (pageId: number) =>
    ({
      Runtime: {
        evaluate: async ({ expression }: { expression: string }) => {
          if (expression === 'document.readyState') {
            return { result: { value: 'complete' } }
          }
          if (expression.includes('items.push({')) {
            return {
              result: {
                value: {
                  url: 'https://example.com/watch',
                  title: 'Talk',
                  lang: 'en',
                  visibility: pageId === 1 ? 'visible' : 'hidden',
                  viewport: {
                    width: 1280,
                    height: 800,
                    scrollX: 0,
                    scrollY: 0,
                    dpr: 1,
                  },
                  media: [
                    {
                      ...VIDEO,
                      currentTime: 0,
                      paused: true,
                      ...input.media?.(pageId === 1 ? 'user' : 'copy'),
                    },
                  ],
                  embeds: [],
                },
              },
            }
          }
          return { result: { value: true } }
        },
      },
      Page: {
        setDownloadBehavior: async ({ behavior }: { behavior: string }) => {
          pageBehaviors.push(behavior)
        },
        addScriptToEvaluateOnNewDocument: async ({
          source,
        }: {
          source: string
        }) => {
          log.push(`script ${pageId} ${source === MUTE_MEDIA_SCRIPT}`)
          return { identifier: '1' }
        },
        navigate: async ({ url }: { url: string }) => {
          log.push(`navigate ${pageId} ${url}`)
          const custom = await input.onNavigate?.(pageId, url)
          return custom ?? { frameId: 'f' }
        },
        setWebLifecycleState: async () => ({}),
      },
      Emulation: { setFocusEmulationEnabled: async () => ({}) },
    }) as unknown as ProtocolApi
  const info = (pageId: number, tabId: number, targetId: string) => ({
    pageId,
    tabId,
    targetId,
  })
  const session = {
    protocol,
    pages: {
      list: async () => [],
      getInfo: (pageId: number) =>
        pageId === 1
          ? { ...info(1, 11, 'target-1'), isActive: input.shown }
          : pageId === 7
            ? { ...info(7, 77, 'target-7'), isActive: false }
            : undefined,
      getInfoByTarget: (targetId: string) =>
        targetId === 'target-7'
          ? info(7, 77, 'target-7')
          : targetId === 'other-tab'
            ? info(2, 22, 'other-tab')
            : undefined,
      newPage: async (url: string, options: { background?: boolean }) => {
        log.push(`new ${url} background=${options.background}`)
        if (input.failNewPage) throw new Error('tabs are not available')
        return 7
      },
      getSession: async (pageId: number) => ({
        session: pageSession(pageId),
        targetId: pageId === 7 ? 'target-7' : 'target-1',
        sessionId: `s${pageId}`,
      }),
      close: async (pageId: number) => {
        log.push(`close ${pageId}`)
      },
    },
    runFirstInCrossOriginFrames: async (pageId: number, source: string) => {
      log.push(`frames ${pageId} ${source === MUTE_MEDIA_SCRIPT}`)
    },
  } as unknown as BrowserSession
  const ctx: ToolContext = { session }
  return {
    ctx,
    log,
    userTab: pageSession(1),
    fire,
    canceled,
    behaviorCalls,
    pageBehaviors,
  }
}

describe('VideoWorkspace', () => {
  it('drives a hidden, muted copy of a tab the user is looking at', async () => {
    const { ctx, log, userTab } = browser({ shown: true })
    const workspace = new VideoWorkspace(
      ctx,
      1,
      'https://example.com/watch',
      userTab,
      VIDEO,
    )
    const target = await workspace.drive()
    expect(target.where).toBe('copy')
    expect(target.pageId).toBe(7)
    // The copy's own element, not the user's (paused at 0 there).
    expect(target.item.currentTime).toBe(0)
    // Opened blank, muted before any page script, then navigated.
    expect(log.slice(0, 4)).toEqual([
      'new about:blank background=true',
      'script 7 true',
      'frames 7 true',
      'navigate 7 https://example.com/watch',
    ])
    // One copy per call.
    expect(await workspace.drive()).toBe(target)
    expect(await workspace.describe()).toContain('hidden, muted copy')
    await workspace.close()
    expect(log.filter((line) => line.startsWith('close'))).toEqual(['close 7'])
    expect(workspace.notes).toEqual([])
  })

  it('waits for the same video when the copy starts with another one', async () => {
    const stream = { source: 'mse', src: 'blob:x' } as const
    let reads = 0
    const { ctx, userTab } = browser({
      shown: true,
      media: (where) => ({
        ...stream,
        // An advert first, then the video.
        duration: where === 'copy' && ++reads < 3 ? 15 : 600,
      }),
    })
    const workspace = new VideoWorkspace(
      ctx,
      1,
      'https://example.com/watch',
      userTab,
      { ...VIDEO, ...stream },
    )
    const target = await workspace.drive()
    expect(target).toMatchObject({ where: 'copy', item: { duration: 600 } })
    await workspace.close()
  })

  it('uses the copy of a live stream whose length keeps growing', async () => {
    const stream = { source: 'mse', src: 'blob:x' } as const
    const { ctx, userTab } = browser({
      shown: true,
      media: (where) => ({ ...stream, duration: where === 'copy' ? 30 : 604 }),
    })
    const workspace = new VideoWorkspace(
      ctx,
      1,
      'https://example.com/watch',
      userTab,
      { ...VIDEO, ...stream },
    )
    expect((await workspace.drive()).where).toBe('copy')
    await workspace.close()
  })

  it('works in place in a background tab without opening a copy', async () => {
    const { ctx, log, userTab } = browser({ shown: false })
    const workspace = new VideoWorkspace(
      ctx,
      1,
      'https://example.com/watch',
      userTab,
      VIDEO,
    )
    const target = await workspace.drive()
    expect(target).toMatchObject({ where: 'in-place', pageId: 1 })
    expect(target.session).toBe(userTab)
    expect(log.some((line) => line.startsWith('new'))).toBe(false)
    expect(await workspace.describe()).toBeUndefined()
  })

  it('falls back to the tab and says so when a copy cannot be opened', async () => {
    const { ctx, userTab } = browser({ shown: true, failNewPage: true })
    const workspace = new VideoWorkspace(
      ctx,
      1,
      'https://example.com/watch',
      userTab,
      VIDEO,
    )
    const target = await workspace.drive()
    expect(target.where).toBe('in-place')
    expect(workspace.notes[0]).toContain(
      'a hidden copy could not be used (tabs are not available)',
    )
    expect(workspace.notes[0]).toContain('the user may have seen it move')
  })

  it('cancels only the hidden copy download and stops watching when it closes', async () => {
    let fire: (event: string, payload: Record<string, unknown>) => void =
      () => {}
    const b = browser({
      shown: true,
      onNavigate: async (pageId) => {
        if (pageId === 7) {
          fire('downloadWillBegin', {
            guid: 'other',
            frameId: 'other-tab',
            url: 'https://example.com/talk.mp4',
          })
          fire('downloadWillBegin', {
            guid: 'own',
            frameId: 'target-7',
            url: 'https://example.com/talk.mp4',
          })
        }
      },
    })
    fire = b.fire
    const workspace = new VideoWorkspace(
      b.ctx,
      1,
      'https://example.com/watch',
      b.userTab,
      VIDEO,
    )
    const target = await workspace.drive()
    expect(target.where).toBe('copy')
    expect(b.canceled).toEqual(['own'])
    expect(b.pageBehaviors).toEqual([])
    expect(b.behaviorCalls.every((call) => call.behavior === 'default')).toBe(
      true,
    )
    await workspace.close()
    b.fire('downloadWillBegin', {
      guid: 'after',
      frameId: 'target-7',
      url: 'https://example.com/talk.mp4',
    })
    await Bun.sleep(0)
    expect(b.canceled).toEqual(['own'])
  })

  it('does not reopen pages that have no address to open', async () => {
    const { ctx, log, userTab } = browser({ shown: true })
    const workspace = new VideoWorkspace(
      ctx,
      1,
      'blob:https://example.com/1',
      userTab,
      VIDEO,
    )
    expect((await workspace.drive()).where).toBe('in-place')
    expect(log.some((line) => line.startsWith('new'))).toBe(false)
    expect(workspace.notes[0]).toContain('cannot be opened again')
  })
})
