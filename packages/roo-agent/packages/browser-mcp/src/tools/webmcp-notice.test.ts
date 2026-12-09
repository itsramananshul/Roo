import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { webMcpCatalogNotice } from './webmcp'

/** A browser whose monitor session reports WebMCP tools on enable. */
function fakeBrowser(tools: () => { name: string; frameId: string }[]) {
  const handlers = new Map<
    string,
    ((params: unknown, sessionId: string) => void)[]
  >()
  const fire = (event: string, params: unknown) => {
    for (const handler of handlers.get(event) ?? []) handler(params, 'monitor')
  }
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
          fire('WebMCP.toolsAdded', { tools: tools() })
        },
      },
    }),
  }
  const session = {
    protocol,
    connectionEpoch: () => 0,
    pages: { getSession: async () => ({ targetId: 't1', sessionId: 'page' }) },
  } as unknown as BrowserSession
  return { session, fire }
}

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
