import { describe, expect, it, mock } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { currentActor } from '@roo/browser-core/core/actor'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { tabOwnershipOf } from '@roo/browser-core/core/tab-ownership'
import {
  createBrowserOutputFileAccess,
  withBrowserOutputFileAccess,
} from '@roo/browser-mcp/output-file'
import { ownFile, setOwnServerPort } from '@roo/browser-mcp/tools/own-file'
import { TOOL_LIMITS } from '@roo/shared/constants/limits'
import type { ActiveConversationRun } from '../../../../src/api/services/conversation-runs'
import { KlavisService } from '../../../../src/api/services/klavis/service'
import {
  BrowserMcpModule,
  type BrowserToolLease,
} from '../../../../src/api/services/mcp/browser-mcp-module'
import { conversationOwnerId } from '../../../../src/api/services/mcp/tab-caller'
import { askUserBroker } from '../../../../src/lib/ask-user/ask-user-broker'
import { getToolOutputDir } from '../../../../src/lib/data-dir'
import { closeDb, initializeDb } from '../../../../src/lib/db'
import { dbMemoryStore } from '../../../../src/lib/memory/memory-store'
import { createReadTool } from '../../../../src/tools/filesystem/read'

type RegisteredTool = {
  handler: (args: Record<string, unknown>) => Promise<{
    content: Array<{ type: string; text?: string }>
    isError?: boolean
    structuredContent?: unknown
  }>
}

type InspectableMcpServer = {
  _registeredTools: Record<string, RegisteredTool>
}

function inspect(server: unknown): InspectableMcpServer {
  return server as InspectableMcpServer
}

function browserSession(): BrowserSession {
  const pages = [
    {
      pageId: 1,
      targetId: 'target-1',
      tabId: 101,
      url: 'https://example.com',
      title: 'Example',
      isActive: true,
      isLoading: false,
      loadProgress: 1,
      isPinned: false,
      windowId: 7,
    },
  ]

  const session = {
    pages: {
      list: async () => pages,
      getActive: async () => pages[0],
      getInfo: (pageId: number) => pages.find((page) => page.pageId === pageId),
      getSession: async (pageId: number) => ({
        session: {
          Page: {
            getNavigationHistory: async () => ({
              currentIndex: 0,
              entries: pages
                .filter((page) => page.pageId === pageId)
                .map(({ url }) => ({ id: 0, url })),
            }),
            getFrameTree: async () => ({
              frameTree: { frame: { id: 'target-1', url: pages[0].url } },
            }),
            createIsolatedWorld: async () => ({ executionContextId: 1 }),
          },
          DOM: {
            resolveNode: async () => ({ object: { objectId: 'field' } }),
            describeNode: async () => ({
              node: { backendNodeId: 1, attributes: ['type', 'file'] },
            }),
          },
          Runtime: {
            callFunctionOn: async () => ({ result: { value: true } }),
          },
        },
      }),
      getTabId: (pageId: number) =>
        pages.find((page) => page.pageId === pageId)?.tabId,
      getInfoByTarget: (targetId: string) =>
        pages.find((page) => page.targetId === targetId),
      getInfoBySession: (sessionId: string) =>
        sessionId === 'session-1' ? pages[0] : undefined,
      newPage: async (url: string) => {
        pages.push({
          ...pages[0],
          pageId: 2,
          targetId: 'target-2',
          tabId: 102,
          url,
          title: 'New',
          isActive: false,
        })
        return 2
      },
    },
    observe: (pageId: number) => ({
      resolveRef: async () => ({
        ...(await session.pages.getSession(pageId)),
        backendNodeId: 1,
      }),
    }),
    input: () => ({ uploadFile: async () => undefined }),
    nav: (pageId: number) => ({
      goto: async (url: string) => {
        const page = pages.find((entry) => entry.pageId === pageId)
        if (page) page.url = url
      },
      reload: async () => undefined,
    }),
    cdp: async () => ({}),
    cdpJsonForPage: async () => ({}),
    connection: {
      Target: {
        getTargets: async () => ({ targetInfos: [] }),
        attachToTarget: async () => ({ sessionId: 'script-session' }),
      },
      rawSend: async () => ({}),
      session: () => ({}),
    },
  } as unknown as BrowserSession
  return session
}

describe('BrowserMcpModule', () => {
  it('treats a read-only lease as an authoritative permission ceiling', async () => {
    const { browserMcp: runtime, runs } = moduleFixture()
    const conversationId = crypto.randomUUID()
    const lease = runtime.createLease({
      conversationId,
      readOnly: true,
      outputFileAccess: createBrowserOutputFileAccess(),
    })
    runs.start(conversationId, 'read-only-run')

    const server = inspect(
      runtime.createMcpServer({
        leaseToken: lease.token,
        requestedReadOnly: false,
      }),
    )

    expect(Object.keys(server._registeredTools).sort()).toEqual([
      'ask_user',
      'ask_user_wait',
      'audio',
      'cite',
      'console',
      'diff',
      'document_csv',
      'document_docx',
      'document_parse_invoice',
      'document_pdf',
      'document_pptx',
      'document_read',
      'document_xlsx',
      'extract',
      'find',
      'grep',
      'highlight',
      'history',
      'image_annotate',
      'math',
      'network',
      'pdf',
      'pdf_read',
      'playbook_list',
      'point',
      'read',
      'recall',
      'sandbox_list',
      'sandbox_read',
      'screenshot',
      'screenshot_marks',
      'site_notes',
      'snapshot',
      'tabs',
      'tabs_read',
      'verify',
      'wait',
      'web_read',
    ])

    const result = await server._registeredTools.tabs.handler({
      action: 'new',
      url: 'https://example.com',
    })

    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain('read-only')
  })

  it('lets an external MCP client request the same read-only surface', () => {
    const { browserMcp: runtime } = moduleFixture()

    const server = inspect(runtime.createMcpServer({ requestedReadOnly: true }))

    expect(Object.keys(server._registeredTools)).not.toContain('navigate')
    expect(Object.keys(server._registeredTools)).toContain('tabs')
  })

  it('lets a lease change whether site_notes may read memory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'browser-mcp-memory-'))
    initializeDb({ dbPath: join(dir, 'roo.sqlite') })
    try {
      await dbMemoryStore.addNote({
        text: 'Open pull requests as drafts',
        kind: 'site_rule',
        scope: 'example.com',
      })
      const conversationId = crypto.randomUUID()
      const { browserMcp: runtime, runs } = moduleFixture()
      const lease = runtime.createLease({
        conversationId,
        readOnly: false,
        outputFileAccess: createBrowserOutputFileAccess(),
        browserContext: {
          activeTab: { id: 1, url: 'https://example.com/org' },
        },
      })
      runs.start(conversationId, 'run-memory')
      const server = inspect(
        runtime.createMcpServer({ leaseToken: lease.token }),
      )

      lease.updateTurn?.({ memoryAllowed: false })
      const off = await server._registeredTools.site_notes.handler({})
      expect(JSON.stringify(off)).not.toContain('Open pull requests as drafts')

      lease.updateTurn?.({ memoryAllowed: true })
      const on = await server._registeredTools.site_notes.handler({})
      expect(JSON.stringify(on)).toContain('Open pull requests as drafts')
    } finally {
      closeDb()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('does not bind user tabs from tabs list or active', async () => {
    const conversationId = crypto.randomUUID()
    const { browserMcp: runtime, runs } = moduleFixture()
    const lease = runtime.createLease({
      conversationId,
      readOnly: false,
      outputFileAccess: createBrowserOutputFileAccess(),
    })
    runs.start(conversationId, 'run-1')
    const server = inspect(runtime.createMcpServer({ leaseToken: lease.token }))

    await server._registeredTools.tabs.handler({ action: 'list' })
    expect(runs.associated).toEqual([])

    await server._registeredTools.tabs.handler({ action: 'active' })
    expect(runs.associated).toEqual([])
    // Listing tabs is not working in them, so nothing glows either.
    expect(runs.working).toEqual([])
  })

  it('does not replace conversations on tabs merely touched by a script', async () => {
    const conversationId = crypto.randomUUID()
    const { browserMcp: runtime, runs } = moduleFixture()
    const lease = runtime.createLease({
      conversationId,
      readOnly: false,
      outputFileAccess: createBrowserOutputFileAccess(),
    })
    runs.start(conversationId, 'run-2')
    const server = inspect(runtime.createMcpServer({ leaseToken: lease.token }))

    await server._registeredTools.run.handler({
      code: 'await browser.nav(1).reload(); return "done"',
    })

    expect(runs.associated).toEqual([])
    // ...but the tab the script worked in glows for this run.
    expect(runs.working).toEqual([
      { conversationId, runId: 'run-2', tabIds: [101] },
    ])
  })

  it('lights a tab a script drives over raw CDP', async () => {
    const scripts = [
      'await browser.cdpJsonForPage(1, "Runtime.evaluate", "{}")',
      'await browser.cdp("Runtime.evaluate", {}, "session-1")',
      'await browser.connection.Target.attachToTarget({ targetId: "target-1", flatten: true })',
      'const { sessionId } = await browser.connection.Target.attachToTarget({ targetId: "target-1" }); await browser.connection.rawSend("Page.reload", {}, sessionId)',
      'browser.connection.session("session-1")',
    ]
    for (const code of scripts) {
      const conversationId = crypto.randomUUID()
      const { browserMcp: runtime, runs } = moduleFixture()
      const lease = runtime.createLease({
        conversationId,
        readOnly: false,
        outputFileAccess: createBrowserOutputFileAccess(),
      })
      runs.start(conversationId, 'run-raw')
      const server = inspect(
        runtime.createMcpServer({ leaseToken: lease.token }),
      )

      const result = await server._registeredTools.run.handler({ code })

      expect(result.isError).toBeFalsy()
      expect(runs.working.length).toBeGreaterThan(0)
      expect(new Set(runs.working.flatMap((entry) => entry.tabIds))).toEqual(
        new Set([101]),
      )
    }
  })

  it('does not light a tab for raw CDP that names no page', async () => {
    const conversationId = crypto.randomUUID()
    const { browserMcp: runtime, runs } = moduleFixture()
    const lease = runtime.createLease({
      conversationId,
      readOnly: false,
      outputFileAccess: createBrowserOutputFileAccess(),
    })
    runs.start(conversationId, 'run-raw-2')
    const server = inspect(runtime.createMcpServer({ leaseToken: lease.token }))

    await server._registeredTools.run.handler({
      code: 'await browser.connection.Target.getTargets({}); await browser.cdp("Browser.getVersion")',
    })

    expect(runs.working).toEqual([])
  })

  it('links the tab of a window the agent opens to its chat', async () => {
    const session = browserSession()
    Object.assign(session, {
      windows: { create: async () => ({ windowId: 5, activeTabId: 205 }) },
    })
    const { browserMcp, runs } = moduleFixture({ session })
    const conversationId = crypto.randomUUID()
    const lease = browserMcp.createLease({
      conversationId,
      readOnly: false,
      outputFileAccess: createBrowserOutputFileAccess(),
    })
    runs.start(conversationId, 'run-1')
    const { windows } = inspect(
      browserMcp.createMcpServer({ leaseToken: lease.token }),
    )._registeredTools
    await windows.handler({ action: 'create' })
    expect(runs.associated).toEqual([
      { conversationId, runId: 'run-1', tabIds: [205] },
    ])
  })

  it('publishes a created tab before tool completion even if loading later fails', async () => {
    const session = browserSession()
    let release!: () => void
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    let created!: () => void
    const announced = new Promise<void>((resolve) => {
      created = resolve
    })
    session.pages.newPage = async (_url, options) => {
      options?.onCreated?.(102)
      created()
      await blocked
      throw new Error('page load failed after creation')
    }
    const conversationId = crypto.randomUUID()
    const { browserMcp, runs } = moduleFixture({ session })
    runs.start(conversationId, 'early')
    const lease = browserMcp.createLease({
      conversationId,
      readOnly: false,
      outputFileAccess: createBrowserOutputFileAccess(),
    })
    const server = inspect(
      browserMcp.createMcpServer({ leaseToken: lease.token }),
    )
    const executing = server._registeredTools.tabs.handler({
      action: 'new',
      url: 'https://example.com',
    })
    await announced
    expect(runs.associated).toEqual([
      { conversationId, runId: 'early', tabIds: [102] },
    ])
    release()
    expect((await executing).isError).toBe(true)
    expect(runs.associated).toHaveLength(1)
  })

  it('groups the first tab created by an agent call', async () => {
    const conversationId = crypto.randomUUID()
    const { addCreatedPages, browserMcp: runtime, runs } = moduleFixture()
    const run = runs.start(conversationId, 'group-run')
    const lease = runtime.createLease({
      conversationId,
      readOnly: false,
      outputFileAccess: createBrowserOutputFileAccess(),
    })
    const server = inspect(runtime.createMcpServer({ leaseToken: lease.token }))

    await server._registeredTools.tabs.handler({
      action: 'new',
      url: 'https://example.com',
    })

    expect(addCreatedPages).toHaveBeenCalledTimes(1)
    expect(addCreatedPages).toHaveBeenCalledWith(run, [2])
  })

  it('attributes a late tool effect to the run that authorized the call', async () => {
    let finishReload!: () => void
    const reloadBlocked = new Promise<void>((resolve) => {
      finishReload = resolve
    })
    const session = browserSession()
    session.nav = () =>
      ({
        reload: async () => await reloadBlocked,
      }) as ReturnType<BrowserSession['nav']>
    const conversationId = crypto.randomUUID()
    const { browserMcp: runtime, runs } = moduleFixture({ session })
    const lease = runtime.createLease({
      conversationId,
      readOnly: false,
      outputFileAccess: createBrowserOutputFileAccess(),
    })
    runs.start(conversationId, 'run-a')
    const server = inspect(runtime.createMcpServer({ leaseToken: lease.token }))

    const execution = server._registeredTools.run.handler({
      code: 'await browser.nav(1).reload(); return "done"',
    })
    await Promise.resolve()
    runs.start(conversationId, 'run-b')
    finishReload()
    await execution

    expect(runs.associated).toEqual([])
  })

  it('rejects stale internal lease tokens instead of falling back to full access', () => {
    const { browserMcp: runtime } = moduleFixture()

    expect(() =>
      runtime.createMcpServer({ leaseToken: 'stale-token' }),
    ).toThrow('Invalid or expired Roo tool lease')
  })

  it('does not add a per-call lease-liveness guard', async () => {
    const { browserMcp: runtime, runs } = moduleFixture()
    const conversationId = crypto.randomUUID()
    const lease = runtime.createLease({
      conversationId,
      readOnly: false,
      outputFileAccess: createBrowserOutputFileAccess(),
    })
    runs.start(conversationId, 'revoked-run')
    const server = inspect(runtime.createMcpServer({ leaseToken: lease.token }))

    lease.revoke()
    const result = await server._registeredTools.tabs.handler({
      action: 'active',
    })

    expect(result.isError).toBeUndefined()
    expect(() => runtime.createMcpServer({ leaseToken: lease.token })).toThrow(
      'Invalid or expired Roo tool lease',
    )
  })

  it('does not execute through a valid lease outside its active run', async () => {
    const { browserMcp: runtime } = moduleFixture()
    const lease = runtime.createLease({
      conversationId: crypto.randomUUID(),
      readOnly: false,
      outputFileAccess: createBrowserOutputFileAccess(),
    })
    const server = inspect(runtime.createMcpServer({ leaseToken: lease.token }))

    const result = await server._registeredTools.tabs.handler({
      action: 'new',
      url: 'https://example.com',
    })

    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain('active conversation run')
  })

  it('refuses calls of a cancelled turn until the agent begins the next one', async () => {
    const { browserMcp: runtime, runs } = moduleFixture()
    const conversationId = crypto.randomUUID()
    const lease = runtime.createLease({
      conversationId,
      readOnly: false,
      outputFileAccess: createBrowserOutputFileAccess(),
    })
    const server = inspect(runtime.createMcpServer({ leaseToken: lease.token }))
    const call = async () =>
      (await server._registeredTools.tabs.handler({ action: 'active' })).isError
    const first = new AbortController()
    runs.start(conversationId, 'first-run')
    lease.beginTurn?.(first.signal)
    expect(await call()).toBeUndefined()

    first.abort()
    runs.start(conversationId, 'second-run')
    expect(await call()).toBe(true)

    lease.beginTurn?.(new AbortController().signal)
    expect(await call()).toBeUndefined()
  })

  it('applies conversation-running and read-only guards to managed connectors', async () => {
    const getUserIntegrations = mock(async () => [])
    const klavis = new KlavisService({
      rooId: 'roo-test',
      client: { getUserIntegrations } as never,
      connect: () => new Promise(() => {}),
    })
    // Connector tools appear only once the user uses built-in apps.
    klavis.activate()
    const { browserMcp: runtime, runs } = moduleFixture({ klavis })
    const conversationId = crypto.randomUUID()
    const lease = runtime.createLease({
      conversationId,
      readOnly: false,
      outputFileAccess: createBrowserOutputFileAccess(),
    })
    const server = inspect(runtime.createMcpServer({ leaseToken: lease.token }))

    const inactive =
      await server._registeredTools.connector_mcp_servers.handler({})
    expect(inactive.isError).toBe(true)
    expect(getUserIntegrations).not.toHaveBeenCalled()

    runs.start(conversationId, 'connector-run')
    const active = await server._registeredTools.connector_mcp_servers.handler(
      {},
    )
    expect(active.isError).toBeUndefined()
    expect(getUserIntegrations).toHaveBeenCalledTimes(1)

    runs.finish(conversationId)
    const finished =
      await server._registeredTools.connector_mcp_servers.handler({})
    expect(finished.isError).toBe(true)
    expect(getUserIntegrations).toHaveBeenCalledTimes(1)

    lease.beginTurn?.(AbortSignal.abort())
    runs.start(conversationId, 'run-after-stop')
    const late = await server._registeredTools.connector_mcp_servers.handler({})
    expect(late.isError).toBe(true)
    expect(getUserIntegrations).toHaveBeenCalledTimes(1)

    const readOnlyConversationId = crypto.randomUUID()
    const readOnlyLease = runtime.createLease({
      conversationId: readOnlyConversationId,
      readOnly: true,
      outputFileAccess: createBrowserOutputFileAccess(),
    })
    runs.start(readOnlyConversationId, 'read-only-connector-run')
    const readOnlyServer = inspect(
      runtime.createMcpServer({ leaseToken: readOnlyLease.token }),
    )
    // A read-only catalogue lists only tools marked read-only, so managed
    // connectors that always refuse here are left out entirely.
    expect(
      readOnlyServer._registeredTools.connector_mcp_servers,
    ).toBeUndefined()
    expect(getUserIntegrations).toHaveBeenCalledTimes(1)
  })

  it('refreshes mutable browser context without replacing the agent lease', async () => {
    let openedInWindow: number | undefined
    const session = browserSession()
    session.pages.newPage = async (_url, options) => {
      openedInWindow = options?.windowId
      return 2
    }
    const { browserMcp: runtime, runs } = moduleFixture({ session })
    const conversationId = crypto.randomUUID()
    const lease = runtime.createLease({
      conversationId,
      readOnly: false,
      outputFileAccess: createBrowserOutputFileAccess(),
      browserContext: { windowId: 1 },
    })

    lease.updateBrowserContext({ windowId: 22 })
    runs.start(conversationId, 'context-run')
    const server = inspect(runtime.createMcpServer({ leaseToken: lease.token }))
    await server._registeredTools.tabs.handler({
      action: 'new',
      url: 'https://example.com',
    })

    expect(openedInWindow).toBe(22)
  })

  it('gives a chat the tab the user sent along after an outside client used it', async () => {
    // The connection the owners of its tabs are kept for.
    const session = Object.assign(browserSession(), { protocol: {} })
    const { browserMcp: runtime, runs } = moduleFixture({ session })
    const conversationId = crypto.randomUUID()
    const lease = runtime.createLease({
      conversationId,
      readOnly: false,
      outputFileAccess: createBrowserOutputFileAccess(),
      accessMode: 'auto',
      browserContext: { activeTab: { id: 101 } },
    })
    runs.start(conversationId, 'run')
    const { navigate } = inspect(
      runtime.createMcpServer({ leaseToken: lease.token }),
    )._registeredTools
    const goOn = async () => {
      const result = await navigate.handler({
        page: 1,
        action: 'url',
        url: 'https://example.com/next',
      })
      return result.content.map((item) => item.text).join('\n')
    }
    await Bun.sleep(2)
    tabOwnershipOf(session).claim(101, { id: 'mcp:s1', label: 'MCP client' })
    expect(await goOn()).toContain('MCP client')

    await Bun.sleep(2)
    lease.updateBrowserContext({ activeTab: { id: 101 } })
    expect(await goOn()).not.toContain('MCP client')
    expect(tabOwnershipOf(session).get(101)?.ownerId).toBe(
      conversationOwnerId(conversationId),
    )
  })

  it('grants filesystem readback for output created through loopback MCP', async () => {
    const rooDir = mkdtempSync(join(tmpdir(), 'browser-mcp-module-'))
    const previousRooDir = process.env.ROO_DIR
    process.env.ROO_DIR = rooDir
    try {
      const largeText = 'x'.repeat(
        TOOL_LIMITS.INLINE_PAGE_CONTENT_MAX_CHARS + 1,
      )
      const session = {
        pages: {
          getSession: async () => ({
            session: {
              Runtime: {
                evaluate: async () => ({ result: { value: largeText } }),
              },
            },
          }),
          getInfo: () => ({ url: 'https://example.com' }),
          getTabId: () => 101,
        },
      } as unknown as BrowserSession
      const outputFileAccess = createBrowserOutputFileAccess()
      const { browserMcp: runtime, runs } = moduleFixture({ session })
      const conversationId = crypto.randomUUID()
      const lease = runtime.createLease({
        conversationId,
        readOnly: false,
        outputFileAccess,
      })
      runs.start(conversationId, 'output-run')
      const server = inspect(
        runtime.createMcpServer({ leaseToken: lease.token }),
      )

      const result = await server._registeredTools.read.handler({
        page: 1,
        format: 'text',
      })
      const text = result.content.map((item) => item.text ?? '').join('\n')
      const savedPath = text.match(/saved to: (.+\.txt)/)?.[1]
      expect(savedPath).toBeTruthy()
      expect(outputFileAccess.paths.has(savedPath ?? '')).toBe(true)

      const filesystemRead = createReadTool(undefined, {
        allowedOutputPaths: outputFileAccess.paths,
      }) as unknown as {
        execute(input: { path: string }): Promise<{ text: string }>
      }
      const readback = await filesystemRead.execute({ path: savedPath ?? '' })
      expect(readback.text).toContain('x'.repeat(100))
    } finally {
      if (previousRooDir === undefined) {
        delete process.env.ROO_DIR
      } else {
        process.env.ROO_DIR = previousRooDir
      }
      rmSync(rooDir, { recursive: true, force: true })
    }
  })

  it('grants filesystem readback for downloads created through loopback MCP', async () => {
    const rooDir = mkdtempSync(join(tmpdir(), 'browser-tool-download-'))
    const previousRooDir = process.env.ROO_DIR
    process.env.ROO_DIR = rooDir
    try {
      let downloadDir = ''
      type DownloadHandler = (params: Record<string, unknown>) => void
      const handlers: Record<string, DownloadHandler> = {}
      const session = {
        input: () => ({
          click: async () => {
            writeFileSync(
              join(downloadDir, 'report.csv'),
              'name,value\nneo,1\n',
            )
            handlers.downloadWillBegin?.({
              guid: 'download-1',
              suggestedFilename: 'report.csv',
            })
            handlers.downloadProgress?.({
              guid: 'download-1',
              state: 'completed',
            })
          },
        }),
        // Downloads are browser-wide: Browser.setDownloadBehavior + events.
        protocol: {
          Browser: {
            setDownloadBehavior: async (params: { downloadPath?: string }) => {
              if (params.downloadPath) downloadDir = params.downloadPath
            },
            on: (event: string, handler: DownloadHandler) => {
              handlers[event] = handler
              return () => {
                delete handlers[event]
              }
            },
          },
        },
        pages: {
          getInfo: () => ({ url: 'https://example.com' }),
          getTabId: () => 101,
        },
        downloadCauses: {
          causeOf: async () => ({
            by: 'agent',
            agentId: conversationOwnerId(conversationId),
          }),
        },
      } as unknown as BrowserSession
      const outputFileAccess = createBrowserOutputFileAccess()
      const { browserMcp: runtime, runs } = moduleFixture({ session })
      const conversationId = crypto.randomUUID()
      const lease = runtime.createLease({
        conversationId,
        readOnly: false,
        outputFileAccess,
      })
      runs.start(conversationId, 'download-run')
      const server = inspect(
        runtime.createMcpServer({ leaseToken: lease.token }),
      )

      const result = await server._registeredTools.download.handler({
        page: 1,
        ref: 'e12',
      })
      const text = result.content.map((item) => item.text ?? '').join('\n')
      const savedPath = text.match(/to: (.+report\.csv)/)?.[1]
      expect(savedPath).toBeTruthy()
      expect(outputFileAccess.paths.has(savedPath ?? '')).toBe(true)

      const filesystemRead = createReadTool(undefined, {
        allowedOutputPaths: outputFileAccess.paths,
      }) as unknown as {
        execute(input: { path: string }): Promise<{ text: string }>
      }
      const readback = await filesystemRead.execute({ path: savedPath ?? '' })
      expect(readback.text).toContain('neo,1')
    } finally {
      if (previousRooDir === undefined) {
        delete process.env.ROO_DIR
      } else {
        process.env.ROO_DIR = previousRooDir
      }
      rmSync(rooDir, { recursive: true, force: true })
    }
  })

  describe("asking before Roo's own pages and local files", () => {
    const FILE = 'file:///etc/hosts'
    const SETTINGS =
      'chrome-extension://iabchgbhjfnkjmbmhcncfjmjbdiomica/app.html#/settings'

    function openTab(
      turn: Partial<Parameters<BrowserMcpModule['createLease']>[0]>,
      url: string,
      changed?: Parameters<NonNullable<BrowserToolLease['updateTurn']>>[0],
    ) {
      const session = browserSession()
      const { browserMcp, runs } = moduleFixture({ session })
      const conversationId = crypto.randomUUID()
      const lease = browserMcp.createLease({
        conversationId,
        readOnly: false,
        outputFileAccess: createBrowserOutputFileAccess(),
        ...turn,
      })
      if (changed) lease.updateTurn?.(changed)
      runs.start(conversationId, 'run-1')
      const { tabs } = inspect(
        browserMcp.createMcpServer({ leaseToken: lease.token }),
      )._registeredTools
      return {
        lease,
        result: tabs.handler({ action: 'new', url }),
        opened: async () =>
          (await session.pages.list()).some((page) => page.url === url),
        question: async () => {
          await Bun.sleep(20)
          return askUserBroker.list(conversationId)[0]
        },
      }
    }

    it('opens them in Auto and Manual only after a yes', async () => {
      for (const accessMode of ['auto', 'manual'] as const) {
        for (const url of [FILE, SETTINGS]) {
          const yes = openTab({ accessMode }, url)
          const asked = await yes.question()
          expect(asked?.kind).toBe('approval')
          expect(await yes.opened()).toBe(false)
          askUserBroker.answer(asked?.id ?? '', { approved: true })
          expect((await yes.result).isError).toBeUndefined()
          expect(await yes.opened()).toBe(true)

          const no = openTab({ accessMode }, url)
          askUserBroker.answer((await no.question())?.id ?? '', {
            approved: false,
          })
          const refused = await no.result
          expect(refused.isError).toBe(true)
          expect(refused.content[0]?.text).toContain('The user said no')
          expect(await no.opened()).toBe(false)
        }
      }
    })

    it('asks nothing in Full access, for the workspace or an attached tab', async () => {
      for (const turn of [
        { accessMode: 'full' as const },
        { accessMode: 'auto' as const, workspaceDir: '/etc' },
        {
          accessMode: 'auto' as const,
          browserContext: { selectedTabs: [{ id: 5, url: FILE }] },
        },
      ]) {
        const call = openTab(turn, FILE)
        expect(await call.question()).toBeUndefined()
        expect((await call.result).isError).toBeUndefined()
        expect(await call.opened()).toBe(true)
      }
    })

    it('reads a file of another chat only in a tab the user gave it', async () => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'given-tabs-')))
      const previous = process.env.ROO_DIR
      process.env.ROO_DIR = dir
      setOwnServerPort(9105)
      try {
        const folder = await getToolOutputDir()
        const [active, attached, other] = ['a', 'b', 'c'].map((name) => {
          const path = join(folder, `${name}.pdf`)
          writeFileSync(path, name)
          return `http://127.0.0.1:9105/files/raw?${new URLSearchParams({ path })}`
        })
        const outputFileAccess = createBrowserOutputFileAccess()
        const call = openTab(
          {
            accessMode: 'full',
            outputFileAccess,
            browserContext: {
              activeTab: { id: 5, url: active },
              selectedTabs: [{ id: 6, url: attached }],
            },
          },
          'https://example.com/',
        )
        await call.result
        const read = (url: string) =>
          withBrowserOutputFileAccess(outputFileAccess, () => ownFile(url))
        expect(await read(active)).toBeDefined()
        expect(await read(attached)).toBeDefined()
        await expect(read(other)).rejects.toThrow('in this conversation')
      } finally {
        setOwnServerPort(undefined)
        if (previous === undefined) delete process.env.ROO_DIR
        else process.env.ROO_DIR = previous
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('goes on at once when the mode changes to Full access', async () => {
      const call = openTab({ accessMode: 'auto' }, FILE)
      expect(await call.question()).toBeDefined()
      call.lease.updateTurn?.({ accessMode: 'full' })
      expect((await call.result).isError).toBeUndefined()
      expect(await call.question()).toBeUndefined()
      expect(await call.opened()).toBe(true)
    })

    it('knows the workspace after a change of the mode alone', async () => {
      const chat = { accessMode: 'full' as const, workspaceDir: '/etc' }
      const kept = openTab(chat, FILE, { accessMode: 'auto' })
      expect(await kept.question()).toBeUndefined()
      await kept.result
      expect(await kept.opened()).toBe(true)

      const taken = { accessMode: 'auto' as const, workspaceDir: undefined }
      const call = openTab(chat, FILE, taken)
      expect(await call.question()).toBeDefined()
      call.lease.updateTurn?.({ accessMode: 'full' })
      await call.result
    })

    it('asks before a script reaches the server in Auto and Manual', async () => {
      const code = `return typeof Bun`
      for (const accessMode of ['auto', 'manual', 'full'] as const) {
        const { browserMcp, runs } = moduleFixture()
        const conversationId = crypto.randomUUID()
        const lease = browserMcp.createLease({
          conversationId,
          readOnly: false,
          outputFileAccess: createBrowserOutputFileAccess(),
          accessMode,
        })
        runs.start(conversationId, 'run-1')
        const { run } = inspect(
          browserMcp.createMcpServer({ leaseToken: lease.token }),
        )._registeredTools
        const result = run.handler({ code })
        await Bun.sleep(20)
        const [question] = askUserBroker.list(conversationId)
        if (accessMode === 'full') {
          expect(question).toBeUndefined()
          expect((await result).isError).toBeUndefined()
          continue
        }
        expect(question?.question).toContain('run its own scripts')
        askUserBroker.answer(question?.id ?? '', { approved: false })
        const refused = await result
        expect(refused.isError).toBe(true)
        expect(refused.content[0]?.text).toContain('nothing was run')
      }
    })

    it('asks before a file goes to a website, unless it was made in this run', async () => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'upload-')))
      try {
        for (const accessMode of ['auto', 'manual', 'full'] as const) {
          const made = join(dir, `${accessMode}-made.csv`)
          const own = join(dir, `${accessMode}-own.txt`)
          for (const path of [made, own]) writeFileSync(path, 'x')
          const session = browserSession()
          const { browserMcp, runs } = moduleFixture({ session })
          const conversationId = crypto.randomUUID()
          const outputFileAccess = createBrowserOutputFileAccess()
          const lease = browserMcp.createLease({
            conversationId,
            readOnly: false,
            outputFileAccess,
            accessMode,
            // The user handed this tab over, so the agent may work in it.
            browserContext: {
              selectedTabs: [{ id: 101, url: 'https://example.com' }],
            },
          })
          runs.start(conversationId, 'run-1')
          outputFileAccess.record(made)
          const { upload } = inspect(
            browserMcp.createMcpServer({ leaseToken: lease.token }),
          )._registeredTools
          const send = async (path: string) => {
            let done = false
            const result = upload
              .handler({ page: 1, ref: 'e1', file: path })
              .finally(() => {
                done = true
              })
            const open = () => askUserBroker.list(conversationId)[0]
            while (!done && !open()) await Bun.sleep(5)
            const question = open()
            if (question) askUserBroker.answer(question.id, { approved: false })
            return { question, result: await result }
          }
          expect((await send(made)).question, accessMode).toBeUndefined()
          const { question, result } = await send(own)
          if (accessMode === 'full') {
            expect(question).toBeUndefined()
          } else {
            expect(question?.question).toContain(own)
            expect(result.content[0]?.text).toContain('nothing was uploaded')
          }
        }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it("sends a downloaded file unasked only if it is surely the agent's and not refused", async () => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'upload-')))
      // A busy computer takes longer to ask.
      const questionOf = async (conversationId: string, expected: boolean) => {
        const until = Date.now() + (expected ? 5_000 : 30)
        while (Date.now() < until) {
          await Bun.sleep(10)
          const [question] = askUserBroker.list(conversationId)
          if (question) return question
        }
      }
      try {
        const cases = [
          { name: 'own.pdf', by: 'agent', asks: false },
          { name: 'yes.exe', by: 'agent', answer: true, asks: false },
          { name: 'no.exe', by: 'agent', answer: false, asks: true },
          { name: 'his.pdf', by: 'user', asks: true },
          { name: 'his.exe', by: 'user', asks: true },
          { name: 'unclear.pdf', by: 'unclear', asks: true },
          { name: 'unclear.exe', by: 'unclear', answer: true, asks: true },
        ]
        for (const { name, by, answer, asks } of cases) {
          const handlers = new Map<string, (event: unknown) => void>()
          const session = browserSession()
          const conversationId = crypto.randomUUID()
          Object.assign(session, {
            protocol: {
              ...session.protocol,
              Browser: {
                on: (event: string, handler: (event: unknown) => void) =>
                  handlers.set(event, handler),
                setDownloadBehavior: async () => {},
              },
            },
            downloadCauses: {
              causeOf: async () => ({
                by,
                agentId: conversationOwnerId(conversationId),
              }),
            },
          })
          const { browserMcp, runs } = moduleFixture({ session })
          const lease = browserMcp.createLease({
            conversationId,
            readOnly: false,
            outputFileAccess: createBrowserOutputFileAccess(),
            accessMode: 'auto',
            browserContext: {
              selectedTabs: [{ id: 101, url: 'https://example.com' }],
            },
          })
          runs.start(conversationId, 'run-1', 'auto')
          const { upload, tabs } = inspect(
            browserMcp.createMcpServer({ leaseToken: lease.token }),
          )._registeredTools
          await tabs.handler({ action: 'list' })
          const file = join(dir, name)
          writeFileSync(file, 'x')
          handlers.get('downloadWillBegin')?.({
            guid: name,
            frameId: 'target-1',
            url: `https://files.example/${name}`,
            suggestedFilename: name,
          })
          handlers.get('downloadProgress')?.({
            guid: name,
            state: 'completed',
            filePath: file,
          })
          const risk = await questionOf(conversationId, answer !== undefined)
          expect(risk !== undefined, name).toBe(answer !== undefined)
          if (risk) askUserBroker.answer(risk.id, { approved: answer })
          await Bun.sleep(100)
          // Another file may have taken the name of a refused one.
          if (!existsSync(file)) writeFileSync(file, 'y')
          utimesSync(file, new Date(0), new Date(0))
          const result = upload.handler({ page: 1, ref: 'e1', file })
          const question = await questionOf(conversationId, asks)
          expect(question !== undefined, name).toBe(asks)
          if (question) {
            askUserBroker.answer(question.id, { approved: false })
            expect((await result).content[0]?.text).toContain(
              'nothing was uploaded',
            )
          }
          await result
        }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('keeps external MCP clients as they are', async () => {
      const session = browserSession()
      const { browserMcp } = moduleFixture({ session })
      const { tabs } = inspect(browserMcp.createMcpServer())._registeredTools
      const result = await tabs.handler({ action: 'new', url: FILE })
      expect(result.isError).toBeUndefined()
    })
  })

  describe('an agent that downloads a file that may be harmful', () => {
    /** Opening a tab on `url` downloads it, as Chromium does for a file. */
    function openFile(
      turn: { accessMode?: 'auto' | 'manual' | 'full' } | 'outside',
      name = 'setup.exe',
    ) {
      const handlers = new Map<string, (event: unknown) => void>()
      const cancelled: string[] = []
      const enabled: unknown[] = []
      const session = browserSession()
      const newPage = session.pages.newPage.bind(session.pages)
      Object.assign(session, {
        downloadCauses: {
          causeOf: async (guid: string) =>
            guid.startsWith('his') ? { by: 'user' } : { by: 'agent', agentId },
        },
        protocol: {
          Browser: {
            on: (event: string, handler: (event: unknown) => void) =>
              handlers.set(event, handler),
            setDownloadBehavior: async (params: unknown) => {
              enabled.push(params)
            },
            cancelDownload: async ({ guid }: { guid: string }) => {
              cancelled.push(guid)
              handlers.get('downloadProgress')?.({ guid, state: 'canceled' })
            },
          },
        },
      })
      session.pages.newPage = async (url, options) => {
        const pageId = await newPage(url, options)
        if (turn === 'outside') agentId = currentActor()?.id ?? ''
        if (enabled.length > 0) {
          handlers.get('downloadWillBegin')?.({
            guid: 'g',
            frameId: 'target-2',
            url,
            suggestedFilename: name,
          })
        }
        options?.onCreated?.(102)
        return pageId
      }
      const { browserMcp, runs } = moduleFixture({ session })
      const conversationId = crypto.randomUUID()
      // An outside program gets its name with its first call.
      let agentId = conversationOwnerId(conversationId)
      const lease =
        turn === 'outside'
          ? undefined
          : browserMcp.createLease({
              conversationId,
              readOnly: false,
              outputFileAccess: createBrowserOutputFileAccess(),
              ...turn,
            })
      if (turn !== 'outside') {
        runs.start(conversationId, 'run-1', turn.accessMode)
      }
      const {
        tabs,
        run: script,
        console: logs,
      } = inspect(
        browserMcp.createMcpServer(lease && { leaseToken: lease.token }),
      )._registeredTools
      const result = tabs
        .handler({ action: 'new', url: `https://files.example/${name}` })
        .then(({ content }) => content.map(({ text }) => text).join('\n'))
      return {
        result,
        cancelled,
        told: runs.told,
        browserMcp,
        conversationId,
        runs,
        session,
        openTab: () =>
          tabs.handler({ action: 'new', url: 'https://files.example/a.pdf' }),
        console: (args: Record<string, unknown>) => logs.handler(args),
        script: (code: string) =>
          script
            .handler({ code })
            .then(({ content }) => content.map(({ text }) => text).join('\n')),
        download: (suggestedFilename: string, frameId = 'target-2') =>
          handlers.get('downloadWillBegin')?.({
            guid: suggestedFilename,
            frameId,
            url: `https://files.example/${suggestedFilename}`,
            suggestedFilename,
          }),
        question: async () => {
          await Bun.sleep(50)
          return askUserBroker.list(conversationId)[0]
        },
      }
    }

    it('asks in Auto and Manual, and a no cancels the download', async () => {
      for (const accessMode of ['auto', 'manual'] as const) {
        const no = openFile({ accessMode })
        const asked = await no.question()
        expect(asked?.question).toContain('may be harmful: setup.exe')
        askUserBroker.answer(asked?.id ?? '', { approved: false })
        expect(await no.result).toContain('the user said no')
        expect(no.cancelled).toEqual(['g'])

        const yes = openFile({ accessMode })
        askUserBroker.answer((await yes.question())?.id ?? '', {
          approved: true,
        })
        expect(await yes.result).toContain('still wants it')
        expect(yes.cancelled).toEqual([])
        expect(yes.told).toEqual([])
      }
    })

    it('tells the user in Full access without asking', async () => {
      const full = openFile({ accessMode: 'full' })
      expect(await full.question()).toBeUndefined()
      expect(await full.result).toContain('Roo has told the user so')
      expect(full.told).toEqual([expect.stringContaining('`setup.exe`')])
      expect(full.cancelled).toEqual([])
    })

    it('says so in the result for a program outside Roo', async () => {
      const outside = openFile('outside')
      expect(await outside.result).toContain('Tell the user so')
      expect(outside.cancelled).toEqual([])
      expect(outside.told).toEqual([])
    })

    it("goes on with the run's access mode after the run has ended", async () => {
      for (const accessMode of ['auto', 'full'] as const) {
        const late = openFile({ accessMode }, 'report.pdf')
        await late.result
        late.runs.finish(late.conversationId)
        let reopened = 0
        late.browserMcp.noteRunEnded(late.conversationId, {
          accessMode: () => accessMode,
          reopen: async (work) => {
            reopened++
            late.runs.start(late.conversationId, 'run-2', accessMode)
            await Promise.race([work(), Bun.sleep(300)])
            return true
          },
        })
        late.download('late.exe')
        await Bun.sleep(300)
        const asked = await late.question()
        expect(reopened).toBe(1)
        expect(asked !== undefined).toBe(accessMode === 'auto')
        expect(late.told).toHaveLength(accessMode === 'full' ? 1 : 0)
      }
    })

    it('has the mode of a turn from its start, before any call in it', async () => {
      for (const [before, now] of [
        ['full', 'auto'],
        ['auto', 'full'],
      ] as const) {
        const chat = openFile({ accessMode: before }, 'report.pdf')
        await chat.result
        chat.runs.finish(chat.conversationId)
        chat.browserMcp.noteRunEnded(chat.conversationId, {
          accessMode: () => before,
          reopen: async () => false,
        })
        chat.runs.start(chat.conversationId, 'run-2', now)
        chat.download('late.exe')
        await Bun.sleep(300)
        expect((await chat.question()) !== undefined).toBe(now === 'auto')
        expect(chat.told).toHaveLength(now === 'full' ? 1 : 0)
      }
    })

    it('asks when the mode is not known', async () => {
      const unknown = openFile({})
      expect((await unknown.question())?.question).toContain('setup.exe')
      expect(unknown.told).toEqual([])
    })

    it('says nothing about a file the user has started', async () => {
      for (const accessMode of ['auto', 'manual', 'full'] as const) {
        const chat = openFile({ accessMode }, 'report.pdf')
        await chat.result
        chat.download('his.dmg')
        expect(await chat.question()).toBeUndefined()
        expect(chat.told).toEqual([])
        expect(chat.cancelled).toEqual([])
      }
    })

    it('sends every command of a call under the name of its agent', async () => {
      const chat = openFile({ accessMode: 'full' }, 'report.pdf')
      await chat.result
      const seen: unknown[] = []
      const { newPage } = chat.session.pages
      chat.session.pages.newPage = async (...args) => {
        seen.push(currentActor())
        return await newPage(...args)
      }
      Object.assign(chat.session, {
        cdp: async () => seen.push(currentActor()),
      })
      await chat.openTab()
      await chat.script(`await browser.cdp('Target.getTargets')`)
      const id = conversationOwnerId(chat.conversationId)
      expect(seen).toEqual([
        { id, acting: false },
        { id, acting: true },
      ])
      expect(currentActor()).toBeUndefined()
    })

    it('counts a logpoint as a script of the agent, and reading not', async () => {
      const chat = openFile({ accessMode: 'full' }, 'report.pdf')
      await chat.result
      const seen: unknown[] = []
      const { getSession } = chat.session.pages
      chat.session.pages.getSession = async (pageId) => {
        seen.push(currentActor()?.acting)
        return await getSession(pageId)
      }
      await chat.console({ action: 'read', page: 2 })
      expect(new Set(seen)).toEqual(new Set([false]))
      seen.length = 0
      await chat.console({
        action: 'logpoint',
        page: 2,
        file: 'app.js',
        line: 1,
        expression: 'save()',
      })
      expect(new Set(seen)).toEqual(new Set([true]))
    })

    it('adds nothing for a harmless file', async () => {
      for (const accessMode of ['auto', 'full'] as const) {
        const pdf = openFile({ accessMode }, 'report.pdf')
        expect(await pdf.question()).toBeUndefined()
        expect(await pdf.result).not.toContain('harmful')
        expect(pdf.told).toEqual([])
      }
    })
  })
})

class TestConversationRuns {
  readonly associated: Array<{
    conversationId: string
    runId: string
    tabIds: number[]
  }> = []
  readonly working: Array<{
    conversationId: string
    runId: string
    tabIds: number[]
  }> = []
  readonly told: string[] = []
  private readonly active = new Map<string, ActiveConversationRun>()

  activeRun(conversationId: string): ActiveConversationRun | undefined {
    return this.active.get(conversationId)
  }

  start(
    conversationId: string,
    runId: string,
    accessMode?: ActiveConversationRun['accessMode'],
  ): ActiveConversationRun {
    const abortController = new AbortController()
    let run!: ActiveConversationRun
    run = {
      conversationId,
      runId,
      startedAt: Date.now(),
      hasOpenToolCall: () => false,
      accessMode,
      saved: false,
      panelsVisible: true,
      tabGroup: { title: 'roo/test', colorKey: 'browseros' },
      signal: abortController.signal,
      associateTabs: (tabIds) => {
        if (this.active.get(conversationId) !== run) return false
        this.associated.push({ conversationId, runId, tabIds: [...tabIds] })
        return true
      },
      markWorkingTabs: (tabIds) => {
        if (this.active.get(conversationId) !== run) return false
        this.working.push({ conversationId, runId, tabIds: [...tabIds] })
        return true
      },
      tellUser: (markdown) => {
        this.told.push(markdown)
        return true
      },
    }
    this.active.set(conversationId, run)
    return run
  }

  finish(conversationId: string): void {
    this.active.delete(conversationId)
  }
}

function moduleFixture(
  options: { session?: BrowserSession; klavis?: KlavisService } = {},
) {
  const runs = new TestConversationRuns()
  const addCreatedPages = mock(() => {})
  const browserMcp = new BrowserMcpModule({
    version: 'test',
    browserSession: options.session ?? browserSession(),
    conversationRuns: runs,
    klavis: options.klavis,
    tabGroups: { addCreatedPages },
  })
  return { addCreatedPages, browserMcp, runs }
}
