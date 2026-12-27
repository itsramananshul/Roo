import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { executeTool } from './framework'
import { webMcpCatalogNotice, webmcp } from './webmcp'

/** A browser whose monitor session reports WebMCP tools on enable. */
function fakeBrowser(
  tools: () => { name: string; frameId: string; description?: string }[],
  options: {
    pageEnable?: () => Promise<void>
    webMcpEnable?: () => Promise<void>
    invokeTool?: () => Promise<{ invocationId: string }>
  } = {},
) {
  const handlers = new Map<
    string,
    ((params: unknown, sessionId: string) => void)[]
  >()
  const fire = (event: string, params: unknown) => {
    for (const handler of handlers.get(event) ?? []) handler(params, 'monitor')
  }
  const invokeCalls: unknown[] = []
  const cancelCalls: unknown[] = []
  const protocol = {
    Target: {
      on: () => () => {},
      attachToTarget: async () => ({ sessionId: 'monitor' }),
    },
    onSessionEvent: (
      event: string,
      handler: (p: unknown, s: string) => void,
    ) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler])
      return () => {}
    },
    session: () => ({
      WebMCP: {
        enable: async () => {
          if (options.webMcpEnable) await options.webMcpEnable()
          fire('WebMCP.toolsAdded', { tools: tools() })
        },
        // The page never answers on its own.
        invokeTool: async (params: unknown) => {
          invokeCalls.push(params)
          return options.invokeTool
            ? await options.invokeTool()
            : { invocationId: 'inv-1' }
        },
        cancelInvocation: async (params: unknown) => {
          cancelCalls.push(params)
          return {}
        },
      },
      Page: {
        enable: async () => {
          if (options.pageEnable) await options.pageEnable()
          return {}
        },
      },
    }),
  }
  const session = {
    protocol,
    connectionEpoch: () => 0,
    pages: { getSession: async () => ({ targetId: 't1', sessionId: 'page' }) },
  } as unknown as BrowserSession
  return { session, fire, invokeCalls, cancelCalls }
}

const textOf = (result: { content?: unknown }) =>
  (result.content as Array<{ text?: string }>)
    .map((item) => item.text ?? '')
    .join('\n')

describe('WebMCP tools when the page changes', () => {
  it('forgets a frame tools on navigation and when the frame detaches', async () => {
    const { session, fire } = fakeBrowser(() => [
      { name: 'order', frameId: 'f', description: 'Order' },
      { name: 'search', frameId: 'sub', description: 'Search' },
    ])
    Object.assign(session.pages, {
      getInfo: () => ({ url: 'https://shop.test/' }),
    })
    const initial = await executeTool(
      webmcp,
      { page: 1, action: 'list' },
      { session },
    )
    expect(textOf(initial)).toContain('order')
    expect(textOf(initial)).toContain('search')

    fire('Page.frameDetached', { frameId: 'sub' })
    const afterDetach = await executeTool(
      webmcp,
      { page: 1, action: 'list' },
      { session },
    )
    expect(textOf(afterDetach)).toContain('order')
    expect(textOf(afterDetach)).not.toContain('search')

    fire('Page.frameNavigated', {
      frame: { id: 'f', url: 'https://shop.test/next' },
    })
    const afterNav = await executeTool(
      webmcp,
      { page: 1, action: 'list' },
      { session },
    )
    expect(textOf(afterNav)).toContain('no WebMCP tools')
  })
})

describe('WebMCP call failures', () => {
  it('shows the reason when errorText is empty', async () => {
    const { session, fire } = fakeBrowser(() => [
      { name: 'thr', frameId: 'f', description: 'Buy' },
    ])
    Object.assign(session.pages, {
      getInfo: () => ({ url: 'https://shop.test/' }),
    })
    await executeTool(webmcp, { page: 1, action: 'list' }, { session })
    const call = executeTool(
      webmcp,
      { page: 1, action: 'call', tool: 'thr', input: {} },
      { session },
    )
    setTimeout(() => {
      fire('WebMCP.toolResponded', {
        invocationId: 'inv-1',
        status: 'Error',
        errorText: '',
        exception: { type: 'string', value: 'out of stock' },
      })
    }, 30)
    const result = await call
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('out of stock')
  })

  it('shows an Error description when errorText is empty', async () => {
    const { session, fire } = fakeBrowser(() => [
      { name: 'order', frameId: 'f', description: 'Order' },
    ])
    Object.assign(session.pages, {
      getInfo: () => ({ url: 'https://shop.test/' }),
    })
    await executeTool(webmcp, { page: 1, action: 'list' }, { session })
    const call = executeTool(
      webmcp,
      { page: 1, action: 'call', tool: 'order', input: {} },
      { session },
    )
    setTimeout(() => {
      fire('WebMCP.toolResponded', {
        invocationId: 'inv-1',
        status: 'Error',
        errorText: '',
        exception: {
          type: 'object',
          subtype: 'error',
          description: 'Error: Card declined\n    at sell',
        },
      })
    }, 30)
    const result = await call
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('Card declined')
  })
})

describe('WebMCP call whose long answer cannot be saved', () => {
  it('still reports the finished call and its answer', async () => {
    const previous = process.env.ROO_DIR
    const dir = mkdtempSync(join(tmpdir(), 'webmcp-test-'))
    const notDir = join(dir, 'not-a-directory')
    writeFileSync(notDir, 'x')
    process.env.ROO_DIR = notDir
    try {
      const { session, fire } = fakeBrowser(() => [
        { name: 'search_items', frameId: 'f' },
      ])
      Object.assign(session.pages, {
        getInfo: () => ({ url: 'https://shop.test/' }),
      })
      await executeTool(webmcp, { page: 1, action: 'list' }, { session })
      const call = executeTool(
        webmcp,
        { page: 1, action: 'call', tool: 'search_items', input: {} },
        { session },
      )
      setTimeout(() => {
        fire('WebMCP.toolResponded', {
          invocationId: 'inv-1',
          status: 'Completed',
          output: 'y'.repeat(20_000),
        })
      }, 30)
      const result = await call
      expect(result.isError).toBeFalsy()
      expect(textOf(result)).toContain('could not be saved')
      expect(result.structuredContent).toMatchObject({
        page: 1,
        tool: 'search_items',
        status: 'Completed',
        outputWriteFailed: true,
      })
    } finally {
      if (previous === undefined) delete process.env.ROO_DIR
      else process.env.ROO_DIR = previous
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('WebMCP catalog announcement', () => {
  it('announces once, again on change, and stays quiet otherwise', async () => {
    const { session, fire } = fakeBrowser(() => [
      { name: 'search_items', frameId: 'f' },
      { name: 'add_to_cart', frameId: 'f' },
    ])
    const first = await webMcpCatalogNotice(session, 1)
    expect(first).toContain(
      'declares 2 WebMCP tool(s): "add_to_cart", "search_items"',
    )
    expect(await webMcpCatalogNotice(session, 1)).toBeNull()
    fire('WebMCP.toolsAdded', { tools: [{ name: 'checkout', frameId: 'f' }] })
    expect(await webMcpCatalogNotice(session, 1)).toContain('now declares 3')
    fire('WebMCP.toolsRemoved', {
      tools: [
        { name: 'checkout', frameId: 'f' },
        { name: 'search_items', frameId: 'f' },
        { name: 'add_to_cart', frameId: 'f' },
      ],
    })
    expect(await webMcpCatalogNotice(session, 1)).toBe(
      'This page no longer declares WebMCP tools.',
    )
  })

  it('still announces after an aborted wait or a failed enable', async () => {
    const tools = () => [{ name: 'search_items', frameId: 'f' }]
    const aborted = fakeBrowser(tools)
    const controller = new AbortController()
    const first = webMcpCatalogNotice(aborted.session, 1, controller.signal)
    setTimeout(() => controller.abort(), 50)
    expect(await first).toBeNull()
    expect(await webMcpCatalogNotice(aborted.session, 1)).toContain(
      'declares 1 WebMCP tool(s)',
    )

    let attempts = 0
    const flaky = fakeBrowser(tools, {
      webMcpEnable: async () => {
        attempts += 1
        if (attempts === 1) throw new Error('temporarily busy')
      },
    })
    expect(await webMcpCatalogNotice(flaky.session, 1)).toBeNull()
    expect(await webMcpCatalogNotice(flaky.session, 1)).toContain(
      'declares 1 WebMCP tool(s)',
    )

    let lostAttempts = 0
    const lostSession = fakeBrowser(tools, {
      webMcpEnable: async () => {
        lostAttempts += 1
        if (lostAttempts === 1) {
          throw new Error('Session with given id not found')
        }
      },
    })
    expect(await webMcpCatalogNotice(lostSession.session, 1)).toBeNull()
    expect(await webMcpCatalogNotice(lostSession.session, 1)).toContain(
      'declares 1 WebMCP tool(s)',
    )
  })

  it('does not retry enabling WebMCP on a browser without it', async () => {
    let attempts = 0
    const unsupported = fakeBrowser(
      () => [{ name: 'search_items', frameId: 'f' }],
      {
        webMcpEnable: async () => {
          attempts += 1
          throw new Error("'WebMCP.enable' wasn't found")
        },
      },
    )
    expect(await webMcpCatalogNotice(unsupported.session, 1)).toBeNull()
    expect(await webMcpCatalogNotice(unsupported.session, 1)).toBeNull()
    expect(attempts).toBe(1)
  })

  it('says nothing for pages without tools or without WebMCP', async () => {
    const { session } = fakeBrowser(() => [])
    expect(await webMcpCatalogNotice(session, 1)).toBeNull()
    const broken = {
      pages: {
        getSession: async () => {
          throw new Error('x')
        },
      },
    } as unknown as BrowserSession
    expect(await webMcpCatalogNotice(broken, 1)).toBeNull()
  })
})

describe('a WebMCP call stopped by the user', () => {
  it('does not invoke the tool when Stop came while Page.enable was pending', async () => {
    let release = () => {}
    let markStarted = () => {}
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const pageEnable = new Promise<void>((resolve) => {
      release = resolve
    })
    const { session, invokeCalls } = fakeBrowser(
      () => [{ name: 'search_items', frameId: 'f' }],
      {
        pageEnable: () => {
          markStarted()
          return pageEnable
        },
      },
    )
    Object.assign(session.pages, {
      getInfo: () => ({ url: 'https://shop.test/' }),
    })
    const controller = new AbortController()
    const call = Promise.resolve(
      webmcp.handler(
        { page: 1, action: 'call', tool: 'search_items', input: {} },
        { session, signal: controller.signal },
        undefined as never,
      ),
    ).catch((error: Error) => error)
    await started
    controller.abort()
    release()
    const result = await Promise.race([
      call,
      Bun.sleep(500).then(() => undefined),
    ])
    expect(result).toBeInstanceOf(Error)
    expect(invokeCalls).toEqual([])
  })

  it('cancels the invocation when Stop came while it was being sent', async () => {
    let release = () => {}
    const sent = new Promise<{ invocationId: string }>((resolve) => {
      release = () => resolve({ invocationId: 'inv-1' })
    })
    const { session, invokeCalls, cancelCalls } = fakeBrowser(
      () => [{ name: 'search_items', frameId: 'f' }],
      { invokeTool: () => sent },
    )
    Object.assign(session.pages, {
      getInfo: () => ({ url: 'https://shop.test/' }),
    })
    await executeTool(webmcp, { page: 1, action: 'list' }, { session })
    const controller = new AbortController()
    const call = Promise.resolve(
      webmcp.handler(
        { page: 1, action: 'call', tool: 'search_items', input: {} },
        { session, signal: controller.signal },
        undefined as never,
      ),
    ).catch((error: Error) => error)
    while (invokeCalls.length === 0) await Bun.sleep(5)
    controller.abort()
    release()
    const result = await Promise.race([
      call,
      Bun.sleep(500).then(() => undefined),
    ])
    expect(result).toBeInstanceOf(Error)
    expect(cancelCalls).toEqual([{ invocationId: 'inv-1' }])
  })
})

describe('WebMCP call on a page that goes away', () => {
  it('ends the call when the page navigates before the tool answers', async () => {
    const { session, fire } = fakeBrowser(() => [
      { name: 'search_items', frameId: 'f' },
    ])
    Object.assign(session.pages, {
      getInfo: () => ({ url: 'https://shop.test/' }),
    })
    const call = executeTool(
      webmcp,
      { page: 1, action: 'call', tool: 'search_items', input: {} },
      { session },
    )
    setTimeout(
      () => fire('Page.frameNavigated', { frame: { id: 'f', url: 'x' } }),
      // After the catalog settle wait, while the call waits for the answer.
      600,
    )
    const result = await Promise.race([
      call,
      Bun.sleep(2_000).then(() => undefined),
    ])
    if (!result) throw new Error('the call is still waiting')
    expect(result.isError).toBe(true)
    expect(
      (result.content as Array<{ text?: string }>)[0]?.text ?? '',
    ).toContain('the page navigated before the tool answered')
  })
})
