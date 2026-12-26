/**
 * A tab a chat works in acts as if it were in front, so that its page keeps
 * rendering. That ends with the run. Runs, leases and tools are the production
 * ones; only the browser is fake.
 */

import { describe, expect, it } from 'bun:test'
import { createBrowserOutputFileAccess } from '@roo/browser-mcp/output-file'
import { createMultiAgentBrowser } from '@roo/browser-mcp/tools/multi-agent-browser.test-support'
import type { UIMessageChunk } from 'ai'
import { ConversationRuns } from '../../../../src/api/services/conversation-runs'
import { BrowserMcpModule } from '../../../../src/api/services/mcp/browser-mcp-module'

type RegisteredTools = {
  _registeredTools: Record<
    string,
    {
      handler: (
        args: Record<string, unknown>,
      ) => Promise<{ isError?: boolean; structuredContent?: unknown }>
    }
  >
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

function setUp() {
  const browser = createMultiAgentBrowser()
  /** Pages that believe they are in front. */
  const inFront = new Set<number>()
  const pages = browser.session.pages as unknown as {
    getSession(pageId: number): Promise<{ session: Record<string, unknown> }>
  }
  const getSession = pages.getSession
  pages.getSession = async (pageId) => {
    const attached = await getSession(pageId)
    attached.session.Emulation = {
      setFocusEmulationEnabled: async (params: { enabled: boolean }) => {
        if (params.enabled) inFront.add(pageId)
        else inFront.delete(pageId)
      },
    }
    return attached
  }
  const runs = new ConversationRuns()
  const browserMcp = new BrowserMcpModule({
    version: 'test',
    browserSession: browser.session,
    conversationRuns: runs,
    tabGroups: { addCreatedPages: () => {} },
  })
  const chat = (conversationId: string, page: number) => {
    const { token } = browserMcp.createLease({
      conversationId,
      readOnly: false,
      outputFileAccess: createBrowserOutputFileAccess(),
      browserContext: {
        activeTab: {
          id: browser.tabs.get(page)?.tabId as number,
          pageId: page,
        },
      },
    })
    const { _registeredTools } = browserMcp.createMcpServer({
      leaseToken: token,
      includeStructuredContent: true,
    }) as unknown as RegisteredTools
    let stream: ReadableStreamDefaultController<UIMessageChunk> | undefined
    return {
      start: () =>
        runs.start({
          conversationId,
          messages: [],
          createStream: () =>
            new ReadableStream<UIMessageChunk>({
              start: (controller) => {
                stream = controller
              },
            }),
        }),
      complete: async () => {
        stream?.close()
        await settle()
      },
      call: async (tool: string, args: Record<string, unknown>) => {
        const result = await _registeredTools[tool]?.handler(args)
        expect(result?.isError).toBeFalsy()
        return result?.structuredContent
      },
    }
  }
  return { browser, runs, chat, inFront }
}

describe('a tab a chat worked in', () => {
  for (const end of ['completed', 'stopped', 'deleted'] as const) {
    it(`is an ordinary background tab again once the run is ${end}`, async () => {
      const { browser, runs, chat, inFront } = setUp()
      const mail = browser.openUserTab('https://mail.example')
      const a = chat('a', mail)
      await a.start()
      await a.call('navigate', { page: mail, url: 'https://mail.example/2' })
      const opened = (await a.call('tabs', {
        action: 'new',
        url: 'https://own.example',
      })) as { page: number }
      expect([...inFront]).toEqual([mail, opened.page])

      if (end === 'completed') await a.complete()
      if (end === 'stopped') await runs.stop('a')
      if (end === 'deleted') await runs.delete('a')
      await settle()
      expect([...inFront]).toEqual([])
    })
  }

  it("is live again when the chat's next turn uses it", async () => {
    const { browser, chat, inFront } = setUp()
    const mail = browser.openUserTab('https://mail.example')
    const a = chat('a', mail)
    await a.start()
    await a.call('navigate', { page: mail, url: 'https://mail.example/2' })
    await a.complete()

    await a.start()
    expect(inFront.has(mail)).toBe(false)
    await a.call('run', {
      code: `await browser.pages.getSession(${mail}); return 1`,
    })
    await settle()
    expect(inFront.has(mail)).toBe(true)
    await a.complete()
    expect(inFront.has(mail)).toBe(false)

    await a.start()
    await a.call('navigate', { page: mail, url: 'https://mail.example/3' })
    expect(inFront.has(mail)).toBe(true)
  })

  it('stays live while another running chat works in it', async () => {
    const { browser, chat, inFront } = setUp()
    const mail = browser.openUserTab('https://mail.example')
    const a = chat('a', mail)
    await a.start()
    await a.call('navigate', { page: mail, url: 'https://mail.example/2' })
    await a.complete()
    const b = chat('b', mail)
    await a.start()
    await b.start()
    // A's new turn has not used the tab since; give it back so B may have it.
    await a.call('tabs', { action: 'release', page: mail })
    await b.call('navigate', { page: mail, url: 'https://mail.example/3' })
    await a.complete()
    expect(inFront.has(mail)).toBe(true)
    await b.complete()
    expect(inFront.has(mail)).toBe(false)
  })

  it('does not stay live through a call that outlasts its stopped run', async () => {
    const { browser, runs, chat, inFront } = setUp()
    const mail = browser.openUserTab('https://mail.example')
    const pages = browser.session.pages as unknown as {
      newPage(...args: unknown[]): Promise<number>
    }
    const newPage = pages.newPage.bind(pages)
    let load = () => {}
    const loaded = new Promise<void>((resolve) => {
      load = resolve
    })
    pages.newPage = async (...args) => {
      const page = await newPage(...args)
      await loaded
      return page
    }
    const a = chat('a', mail)
    await a.start()
    const opening = a
      .call('tabs', { action: 'new', url: 'https://slow.example' })
      .catch(() => {})
    await settle()
    await runs.stop('a')
    load()
    await opening
    await settle()
    expect([...inFront]).toEqual([])
  })
})
