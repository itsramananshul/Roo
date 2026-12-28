/**
 * A run that made a page's file button wait for the agent gives the button
 * back when it ends: the user's next click opens the picker as usual.
 */
import { describe, expect, it } from 'bun:test'
import { PageUiTracker } from '@roo/browser-core/core/page-ui'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { tabOwnershipOf } from '@roo/browser-core/core/tab-ownership'
import { file_chooser } from '@roo/browser-mcp/tools/file-chooser'
import { executeTool } from '@roo/browser-mcp/tools/framework'
import { BrowserMcpModule } from '../../../../src/api/services/mcp/browser-mcp-module'

type Handler = (params: unknown, sid?: string) => void

function fakeBrowser() {
  const sessionHandlers = new Map<string, Handler[]>()
  const rootHandlers = new Map<string, Handler[]>()
  const add = (map: Map<string, Handler[]>, event: string, h: Handler) => {
    map.set(event, [...(map.get(event) ?? []), h])
    return () => {
      map.set(
        event,
        (map.get(event) ?? []).filter((x) => x !== h),
      )
    }
  }
  const interceptCalls: boolean[] = []
  const pageSession = {
    Page: {
      setInterceptFileChooserDialog: async (params: { enabled: boolean }) => {
        interceptCalls.push(params.enabled)
      },
    },
    Emulation: {
      setFocusEmulationEnabled: async () => {},
    },
  }
  const connection = {
    connectionEpoch: () => 0,
    onSessionEvent: (event: string, h: Handler) =>
      add(sessionHandlers, event, h),
    session: () => pageSession,
    Target: {
      on: (event: string, h: Handler) => add(rootHandlers, event, h),
      setDiscoverTargets: async () => {},
    },
  }
  const tracker = new PageUiTracker(connection as never)
  tracker.bindPage(1, 'S1', 'T1')
  const info = {
    pageId: 1,
    tabId: 101,
    targetId: 'T1',
    url: 'https://files.example/',
  }
  const session = {
    protocol: connection,
    pageUi: tracker,
    pages: {
      getInfo: () => info,
      list: async () => [info],
      getSession: async () => ({ session: pageSession, sessionId: 'S1' }),
    },
    observe: () => ({
      ownFrameIds: async () => [],
      ownFrameSession: () => undefined,
    }),
  } as unknown as BrowserSession
  const emit = (event: string, params: unknown, sid = 'S1') => {
    for (const h of sessionHandlers.get(event) ?? []) h(params, sid)
  }
  return { session, tracker, pageSession, interceptCalls, emit }
}

describe('a file button the agent held', () => {
  it.each([true, false])(
    "is the user's again when the run ends (their click came first: %p)",
    async (clicked) => {
      const { session, tracker, interceptCalls, emit } = fakeBrowser()
      let runEnded: ((id: string, tabs: number[]) => void) | undefined
      new BrowserMcpModule({
        version: '0',
        browserSession: session,
        conversationRuns: {
          activeRun: () => undefined,
          onRunEnded: (listener) => {
            runEnded = listener
          },
        },
      })
      const caller = { id: 'conversation:c1', label: 'run' }
      tabOwnershipOf(session).claim(101, caller)
      await executeTool(file_chooser, { action: 'arm', page: 1 }, {
        session,
        caller,
      } as never)
      expect(tracker.isChooserArmed(1)).toBe(true)
      if (clicked) {
        emit('Page.fileChooserOpened', { mode: 'selectSingle', frameId: 'T1' })
        expect(tracker.pendingFileChooser(1)).toBeDefined()
      }

      runEnded?.('c1', [101])
      for (let i = 0; i < 100 && interceptCalls.at(-1); i++) await Bun.sleep(1)

      expect(interceptCalls.at(-1)).toBe(false)
      expect(tracker.isChooserArmed(1)).toBe(false)
      expect(tracker.pendingFileChooser(1)).toBeUndefined()
    },
  )
})
