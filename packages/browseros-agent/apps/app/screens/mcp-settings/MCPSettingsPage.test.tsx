import { beforeAll, describe, expect, it, mock } from 'bun:test'
import { createElement, type FC, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

// The three sibling sections are stubbed so this exercises the page's own
// composition, including the removal of the old BrowserClaw promo banner from
// between the server header and the integrations list.
mock.module('./MCPServerHeader', () => ({
  MCPServerHeader: () => createElement('div', null, 'server-header'),
}))

mock.module('./IntegrationsSection', () => ({
  IntegrationsSection: () => createElement('div', null, 'integrations'),
}))

mock.module('./MCPToolsSection', () => ({
  MCPToolsSection: () => createElement('div', null, 'tools'),
}))

mock.module('@/components/ui/button', () => ({
  Button: ({ children }: { children?: ReactNode }) =>
    createElement('button', { type: 'button' }, children),
}))

mock.module('@/lib/metrics/track', () => ({
  track: () => {},
}))

mock.module('@/lib/sentry/sentry', () => ({
  sentry: { captureException: () => {} },
}))

mock.module('@/lib/browseros/helpers', () => ({
  getMcpServerUrl: async () => 'http://127.0.0.1:9200/mcp',
}))

let MCPSettingsPage: FC

beforeAll(async () => {
  MCPSettingsPage = (await import('./MCPSettingsPage')).MCPSettingsPage
})

describe('MCPSettingsPage', () => {
  it('stacks the server header, integrations and tools with no promo banner', () => {
    const html = renderToStaticMarkup(createElement(MCPSettingsPage))

    const headerIndex = html.indexOf('server-header')
    const integrationsIndex = html.indexOf('integrations')
    const toolsIndex = html.indexOf('tools')
    expect(headerIndex).toBeGreaterThan(-1)
    expect(integrationsIndex).toBeGreaterThan(headerIndex)
    expect(toolsIndex).toBeGreaterThan(integrationsIndex)

    // The product no longer ships the BrowserClaw adoption banner on this page.
    expect(html).not.toContain('For better MCP support')
  })
})
