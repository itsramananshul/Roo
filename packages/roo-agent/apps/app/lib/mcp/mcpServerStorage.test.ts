import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const stored = new Map<string, unknown>()
mock.module('@wxt-dev/storage', () => ({
  storage: {
    defineItem: (key: string, options: { fallback: unknown }) => ({
      getValue: async () => stored.get(key) ?? options.fallback,
      setValue: async (value: unknown) => {
        stored.set(key, value)
      },
      watch: () => () => {},
    }),
  },
}))
mock.module('@/lib/declined-apps/storage', () => ({
  forgetDeclinedApps: async () => {},
}))

const { useMcpServers } = await import('./mcpServerStorage')
type Server = {
  id: string
  displayName: string
  type: 'managed' | 'custom'
  managedServerName?: string
}
const KEY = 'local:mcpServers'
const read = () => (stored.get(KEY) as Server[] | undefined) ?? []

function mcpApi() {
  let api: ReturnType<typeof useMcpServers> | undefined
  const Probe = () => {
    api = useMcpServers()
    return null
  }
  renderToStaticMarkup(createElement(Probe))
  if (!api) throw new Error('no hook')
  return api
}

function server(id: string, name: string, app = name): Server {
  return { id, displayName: name, type: 'managed', managedServerName: app }
}

beforeEach(() => {
  stored.clear()
})

describe('managed apps in storage', () => {
  it('keeps one row when the same app is connected twice', async () => {
    const mcp = mcpApi()
    await mcp.addServer(server('1', 'Slack'))
    await mcp.addServer(server('2', 'Slack'))

    expect(read().map((each) => each.managedServerName)).toEqual(['Slack'])
  })

  it('removes both rows when one of two saved copies is removed', async () => {
    stored.set(KEY, [
      server('1', 'Gmail'),
      server('2', 'Gmail'),
      server('3', 'Slack'),
    ])
    const mcp = mcpApi()
    await mcp.removeServer('1')

    expect(read().map((each) => each.managedServerName)).toEqual(['Slack'])
  })

  it('drops copies already saved when another app is added', async () => {
    stored.set(KEY, [server('1', 'Gmail'), server('2', 'Gmail')])
    const mcp = mcpApi()
    await mcp.addServer(server('3', 'Slack'))

    expect(read().map((each) => each.managedServerName)).toEqual([
      'Gmail',
      'Slack',
    ])
  })
})
