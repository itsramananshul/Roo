/**
 * @license
 * Copyright 2025 BrowserOS
 */

import { describe, expect, it, mock } from 'bun:test'
import { asSchema } from 'ai'
import type { KlavisClient } from '../../../../src/api/services/klavis/client'
import { MemoryConnectedAppsStore } from '../../../../src/api/services/klavis/connected-apps-store'
import { KlavisService } from '../../../../src/api/services/klavis/service'
import type {
  KlavisSessionHandle,
  StrataCreateResponse,
  UserIntegration,
} from '../../../../src/api/services/klavis/types'
import { appCallTiming } from '../../../../src/lib/slow-app-calls'

class StubKlavisClient {
  integrations: UserIntegration[] = []
  createStrataCalls: string[][] = []

  async createStrata(
    userId: string,
    servers: string[],
  ): Promise<StrataCreateResponse> {
    this.createStrataCalls.push(servers)
    return {
      strataServerUrl: `https://strata.test/${userId}`,
      strataId: 'strata-123',
      addedServers: servers,
      oauthUrls: Object.fromEntries(
        servers.map((server) => [server, `https://oauth.test/${server}`]),
      ),
      apiKeyUrls: {},
    }
  }

  getUserIntegrationsCalls = 0

  async getUserIntegrations(): Promise<UserIntegration[]> {
    this.getUserIntegrationsCalls++
    return this.integrations
  }

  submitApiKey = mock(async () => {})
  deleteServersFromStrata = mock(async () => {})
}

const asClient = (stub: StubKlavisClient): KlavisClient =>
  stub as unknown as KlavisClient

function createHandle(
  overrides: Partial<KlavisSessionHandle> = {},
): KlavisSessionHandle {
  return {
    rooId: 'roo-1',
    tools: [
      {
        name: 'gmail_search',
        description: 'Search Gmail',
        inputSchema: { type: 'object' },
      } as never,
    ],
    callTool: mock(async () => ({
      content: [
        { type: 'text', text: 'Found 2 threads' },
        {
          type: 'image',
          data: 'ZmFrZS1pbWFnZQ==',
          mimeType: 'image/png',
        },
      ],
    })),
    close: mock(async () => {}),
    ...overrides,
  }
}

const nextTick = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('KlavisService', () => {
  it('contacts nothing at launch when the user has no connected apps', async () => {
    const client = new StubKlavisClient()
    let connects = 0
    const service = new KlavisService({
      rooId: 'roo-1',
      createClient: () => asClient(client),
      connectedAppsStore: new MemoryConnectedAppsStore(),
      connect: async () => {
        connects++
        return createHandle()
      },
    })

    await service.reloadApiKey()
    await nextTick()

    expect(connects).toBe(0)
    expect(service.isActive()).toBe(false)
    expect(service.getProxyStatus()).toEqual({ state: 'stopped' })
    expect(service.buildAiSdkToolSet()).toEqual({})
    expect(service.listAvailableConnectors().length).toBeGreaterThan(0)
    expect(await service.getUserIntegrations()).toEqual([])
    expect(client.getUserIntegrationsCalls).toBe(0)
    expect(client.createStrataCalls).toEqual([])
  })

  it('does not retry a refused Klavis key like an outage', async () => {
    let connects = 0
    const service = new KlavisService({
      rooId: 'roo-1',
      createClient: () => asClient(new StubKlavisClient()),
      connectedAppsStore: new MemoryConnectedAppsStore(),
      retryDelaysMs: [10, 10, 10],
      connect: async () => {
        connects++
        throw new Error('Klavis error: 401 Unauthorized - bad key')
      },
    })
    service.activate()
    await nextTick()
    await nextTick()
    expect(service.getProxyStatus()).toEqual({
      state: 'unavailable',
      error: 'Klavis error: 401 Unauthorized - bad key',
    })
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(connects).toBe(1)
  })

  it('starts a new attempt after an outage from the next build, check or tool list', async () => {
    let down = true
    let connects = 0
    const client = new StubKlavisClient()
    const service = new KlavisService({
      rooId: 'roo-1',
      client: asClient(client),
      retryDelaysMs: [],
      connect: async () => {
        connects++
        if (down) throw new Error('outage')
        return createHandle()
      },
    })
    const makeUnavailable = async () => {
      if (service.getProxyStatus().state !== 'stopped') await service.stop()
      down = true
      service.activate()
      await nextTick()
      expect(service.getProxyStatus().state).toBe('unavailable')
    }

    service.activate()
    await nextTick()
    expect(service.getProxyStatus().state).toBe('unavailable')

    down = false
    expect(service.buildAiSdkToolSet().gmail_search).toBeUndefined()
    await nextTick()
    expect(service.getProxyStatus().state).toBe('ready')
    expect(service.buildAiSdkToolSet().gmail_search).toBeDefined()

    await makeUnavailable()
    connects = 0
    down = false
    await service.getUserIntegrations()
    await nextTick()
    expect(connects).toBe(1)
    expect(service.getProxyStatus().state).toBe('ready')

    await makeUnavailable()
    connects = 0
    down = false
    const registered: string[] = []
    const server = {
      registerTool: (name: string) => {
        registered.push(name)
      },
    } as never
    service.registerMcpTools(server)
    await nextTick()
    expect(connects).toBe(1)
    expect(service.getProxyStatus().state).toBe('ready')
    service.registerMcpTools(server)
    expect(registered).toContain('gmail_search')
  })

  it('tells listeners when the MCP tool catalogue changes', async () => {
    const service = new KlavisService({
      rooId: 'roo-1',
      createClient: () => asClient(new StubKlavisClient()),
      connectedAppsStore: new MemoryConnectedAppsStore(),
      connect: async () => createHandle(),
    })
    const changes = mock(() => {})
    service.onToolsChanged(changes)
    service.activate()
    await nextTick()
    // Once when built-in apps become active, once when the session is ready.
    expect(changes.mock.calls.length).toBeGreaterThanOrEqual(2)
    changes.mockClear()
    await service.stop()
    expect(changes).toHaveBeenCalledTimes(1)
    changes.mockClear()
    await service.stop()
    expect(changes).not.toHaveBeenCalled()
  })

  it('connects at launch when the user has connected apps', async () => {
    const service = new KlavisService({
      rooId: 'roo-1',
      createClient: () => asClient(new StubKlavisClient()),
      connectedAppsStore: new MemoryConnectedAppsStore(['Slack']),
      connect: async () => createHandle(),
    })

    await service.reloadApiKey()
    await nextTick()

    expect(service.getProxyStatus()).toEqual({ state: 'ready', toolCount: 1 })
    expect(service.buildAiSdkToolSet().gmail_search).toBeDefined()
    await service.stop()
  })

  it('starts when the user adds an app and remembers connected apps', async () => {
    const client = new StubKlavisClient()
    const store = new MemoryConnectedAppsStore()
    let connects = 0
    const service = new KlavisService({
      rooId: 'roo-1',
      client: asClient(client),
      connectedAppsStore: store,
      connect: async () => {
        connects++
        return createHandle({ tools: [] })
      },
    })

    const intent = await service.createConnectionIntent('Slack')
    expect(intent.oauthUrl).toBe('https://oauth.test/Slack')
    await nextTick()
    expect(connects).toBe(1)
    expect(service.isActive()).toBe(true)

    client.integrations = [
      { name: 'Slack', isAuthenticated: true },
      { name: 'Gmail', isAuthenticated: false },
    ]
    await service.getUserIntegrations()
    expect(await store.read()).toEqual(['Slack'])

    await service.removeConnector('Slack')
    expect(await store.read()).toEqual([])
    await service.stop()
  })

  it('refreshes integrations once activated from Connect apps', async () => {
    const client = new StubKlavisClient()
    client.integrations = [{ name: 'Slack', isAuthenticated: true }]
    const service = new KlavisService({
      rooId: 'roo-1',
      client: asClient(client),
      connect: async () => await new Promise(() => {}),
    })

    service.activate()

    expect(await service.getUserIntegrations()).toEqual(client.integrations)
    expect(client.getUserIntegrationsCalls).toBe(1)
  })

  it('exposes connector discovery before the proxy is ready', async () => {
    const client = new StubKlavisClient()
    client.integrations = [{ name: 'Slack', isAuthenticated: true }]
    const service = new KlavisService({
      rooId: 'roo-1',
      client: asClient(client),
      connect: async () => await new Promise(() => {}),
    })

    service.start()

    const toolSet = service.buildAiSdkToolSet({
      selectedServerNames: ['Slack'],
    })
    expect(toolSet.connector_mcp_servers).toBeDefined()
    expect(toolSet.gmail_search).toBeUndefined()

    const inventory = await toolSet.connector_mcp_servers.execute?.({})
    expect(inventory).toMatchObject({
      selected: ['Slack'],
      connected: [{ name: 'Slack', isAuthenticated: true }],
      proxy: { state: 'connecting' },
    })
  })

  it('maps MCP content results into model content parts when ready', async () => {
    const handle = createHandle()
    const service = new KlavisService({
      rooId: 'roo-1',
      client: asClient(new StubKlavisClient()),
      connect: async () => handle,
    })

    service.start()
    await nextTick()

    const toolSet = service.buildAiSdkToolSet()
    const searchTool = toolSet.gmail_search

    expect(searchTool).toBeDefined()

    const output = await searchTool.execute?.({})
    const modelOutput = await searchTool.toModelOutput?.({
      toolCallId: 'call-1',
      input: {},
      output,
    })

    expect(modelOutput).toEqual({
      type: 'content',
      value: [
        { type: 'text', text: 'Found 2 threads' },
        {
          type: 'image-data',
          data: 'ZmFrZS1pbWFnZQ==',
          mediaType: 'image/png',
        },
      ],
    })
  })

  it('keeps parameterized connector tool schemas intact for the model', async () => {
    const parameterizedSchema = {
      type: 'object',
      properties: {
        category_names: {
          type: 'array',
          items: { type: 'string' },
          description: 'Categories to expand.',
        },
      },
      required: ['category_names'],
      additionalProperties: false,
    }
    const handle = createHandle({
      tools: [
        {
          name: 'get_category_actions',
          description: 'Expand categories',
          inputSchema: parameterizedSchema,
        } as never,
      ],
    })
    const service = new KlavisService({
      rooId: 'roo-1',
      client: asClient(new StubKlavisClient()),
      connect: async () => handle,
    })

    service.start()
    await nextTick()

    const tool = service.buildAiSdkToolSet().get_category_actions
    expect(tool).toBeDefined()

    // Regression: the remote JSON schema must reach the model unchanged. Routing
    // it through Zod (zod-from-json-schema -> zod-to-json-schema under zod v3)
    // dropped every property, so the model could never supply category_names.
    const advertised = asSchema(tool.inputSchema).jsonSchema as {
      properties?: Record<string, unknown>
      required?: string[]
    }
    expect(advertised.properties?.category_names).toBeDefined()
    expect(advertised.required).toContain('category_names')
  })

  it('maps null MCP results into JSON model output', async () => {
    const handle = createHandle({
      tools: [
        {
          name: 'notion_lookup',
          description: 'Lookup Notion',
          inputSchema: { type: 'object' },
        } as never,
      ],
      callTool: mock(async () => null as never),
    })
    const service = new KlavisService({
      rooId: 'roo-1',
      client: asClient(new StubKlavisClient()),
      connect: async () => handle,
    })

    service.start()
    await nextTick()

    const toolSet = service.buildAiSdkToolSet()
    const lookupTool = toolSet.notion_lookup
    const output = await lookupTool.execute?.({})
    const modelOutput = await lookupTool.toModelOutput?.({
      toolCallId: 'call-2',
      input: {},
      output,
    })

    expect(modelOutput).toEqual({
      type: 'json',
      value: null,
    })
  })

  it('returns an auth URL for an unconnected requested connector', async () => {
    const client = new StubKlavisClient()
    const service = new KlavisService({
      rooId: 'roo-1',
      client: asClient(client),
      retryDelaysMs: [],
      connect: async () => {
        throw new Error('offline')
      },
    })

    service.start()
    await nextTick()

    const toolSet = service.buildAiSdkToolSet()
    const payload = await toolSet.connector_mcp_servers.execute?.({
      server_name: 'Slack',
    })

    expect(payload).toMatchObject({
      connected: false,
      server_name: 'Slack',
      authUrl: 'https://oauth.test/Slack',
      proxy: { state: 'unavailable', error: 'offline' },
    })
    expect(client.createStrataCalls).toEqual([['Slack']])
  })

  it('retries in the background until a connection succeeds', async () => {
    const handle = createHandle({ tools: [] })
    let attempts = 0
    const service = new KlavisService({
      rooId: 'roo-1',
      client: asClient(new StubKlavisClient()),
      retryDelaysMs: [1],
      connect: async () => {
        attempts++
        if (attempts === 1) {
          throw new Error('boom')
        }
        return handle
      },
    })

    service.start()
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(attempts).toBe(2)
    expect(service.getProxyStatus()).toEqual({ state: 'ready', toolCount: 0 })
    await service.stop()
  })

  it('closes a late handle when stopped during an in-flight connect', async () => {
    let releaseConnect: (() => void) | undefined
    const connectStarted = new Promise<void>((resolve) => {
      releaseConnect = resolve
    })
    const handle = createHandle({ tools: [] })
    const service = new KlavisService({
      rooId: 'roo-2',
      client: asClient(new StubKlavisClient()),
      connect: async () => {
        await connectStarted
        return handle
      },
    })

    service.start()
    await service.stop()
    releaseConnect?.()
    await nextTick()

    expect(handle.close).toHaveBeenCalledTimes(1)
    expect(service.getProxyStatus()).toEqual({ state: 'stopped' })
  })

  it('cancels a scheduled retry when stopped', async () => {
    let resolveFirstAttempt: (() => void) | undefined
    const firstAttemptDone = new Promise<void>((resolve) => {
      resolveFirstAttempt = resolve
    })
    let attempts = 0
    const service = new KlavisService({
      rooId: 'roo-3',
      client: asClient(new StubKlavisClient()),
      retryDelaysMs: [20],
      connect: async () => {
        attempts++
        if (attempts === 1) {
          resolveFirstAttempt?.()
          throw new Error('boom')
        }
        return createHandle({ tools: [] })
      },
    })

    service.start()
    await firstAttemptDone
    await service.stop()
    await new Promise((resolve) => setTimeout(resolve, 40))

    expect(attempts).toBe(1)
    expect(service.getProxyStatus()).toEqual({ state: 'stopped' })
  })

  it('gives a tool call the stop signal of its turn', async () => {
    const callTool = mock(async () => ({
      content: [{ type: 'text', text: 'done' }],
    }))
    const handle = createHandle({ callTool })
    const service = new KlavisService({
      rooId: 'roo-1',
      client: asClient(new StubKlavisClient()),
      connect: async () => handle,
    })

    service.start()
    await nextTick()

    const controller = new AbortController()
    const tool = service.buildAiSdkToolSet().gmail_search
    await tool.execute?.(
      { q: 'from:me' },
      { toolCallId: 'call-1', messages: [], abortSignal: controller.signal },
    )

    expect(callTool).toHaveBeenCalledWith(
      'gmail_search',
      { q: 'from:me' },
      controller.signal,
    )
    await service.stop()
  })

  it('reports back on a call without an answer, and does not send it twice', async () => {
    const { checkInMs } = appCallTiming
    appCallTiming.checkInMs = 20
    let answer: (result: never) => void = () => {}
    const callTool = mock(
      () =>
        new Promise<never>((resolve) => {
          answer = resolve
        }),
    )
    const service = new KlavisService({
      rooId: 'roo-1',
      client: asClient(new StubKlavisClient()),
      connect: async () => createHandle({ callTool }),
    })
    service.start()
    await nextTick()
    type Handler = (args: object, ctx: object) => Promise<unknown>
    const tools = new Map<string, Handler>()
    const run = {
      conversationId: 'chat-1',
      signal: new AbortController().signal,
    }
    service.registerMcpTools(
      {
        registerTool: (name: string, _: unknown, handler: Handler) =>
          tools.set(name, handler),
      } as never,
      {},
      { run: () => run },
    )
    const search = () =>
      tools.get('gmail_search')?.(
        { q: 'from:me' },
        { mcpReq: { signal: new AbortController().signal } },
      )

    try {
      expect(JSON.stringify(await search())).toContain('No answer from the app')
    } finally {
      appCallTiming.checkInMs = checkInMs
    }
    const again = search()
    const found = { content: [{ type: 'text', text: 'Found 2 threads' }] }
    answer(found as never)
    expect(await again).toEqual(found)
    expect(callTool).toHaveBeenCalledTimes(1)
    await service.stop()
  })

  it('keeps the new key connection when the old attempt finishes late', async () => {
    const oldClient = { key: 'old' } as unknown as KlavisClient
    const newClient = { key: 'new' } as unknown as KlavisClient
    let releaseOld: (() => void) | undefined
    const oldStarted = new Promise<void>((resolve) => {
      releaseOld = resolve
    })
    const oldHandle = createHandle({
      tools: [
        {
          name: 'old_tool',
          description: 'Old',
          inputSchema: { type: 'object' },
        } as never,
      ],
    })
    const newHandle = createHandle()
    const service = new KlavisService({
      rooId: 'roo-4',
      createClient: (apiKey) => (apiKey === 'old' ? oldClient : newClient),
      connectedAppsStore: new MemoryConnectedAppsStore(['Gmail']),
      retryDelaysMs: [],
      connect: async (deps) => {
        if (deps.client === oldClient) {
          releaseOld?.()
          await new Promise<void>((resolve) => {
            releaseOld = resolve
          })
          return oldHandle
        }
        return newHandle
      },
    })

    const first = service.setApiKey('old')
    await oldStarted
    await service.setApiKey('new')
    await Bun.sleep(5)
    expect(service.getProxyStatus()).toEqual({ state: 'ready', toolCount: 1 })
    releaseOld?.()
    await first
    await Bun.sleep(5)

    expect(oldHandle.close).toHaveBeenCalledTimes(1)
    expect(service.getProxyStatus()).toEqual({ state: 'ready', toolCount: 1 })
    const tools = service.buildAiSdkToolSet()
    expect(tools.gmail_search).toBeDefined()
    expect(tools.old_tool).toBeUndefined()
    await service.stop()
  })

  it('keeps the new key connection when the old attempt fails late', async () => {
    const oldClient = { key: 'old' } as unknown as KlavisClient
    const newClient = { key: 'new' } as unknown as KlavisClient
    let startOld: () => void = () => {}
    let finishOld: () => void = () => {}
    const oldStarted = new Promise<void>((resolve) => {
      startOld = resolve
    })
    const oldFinishes = new Promise<void>((resolve) => {
      finishOld = resolve
    })
    const service = new KlavisService({
      rooId: 'roo-5',
      createClient: (apiKey) => (apiKey === 'old' ? oldClient : newClient),
      connectedAppsStore: new MemoryConnectedAppsStore(['Gmail']),
      retryDelaysMs: [],
      connect: async (deps) => {
        if (deps.client === oldClient) {
          startOld()
          await oldFinishes
          throw new Error('old attempt failed')
        }
        return createHandle()
      },
    })

    const first = service.setApiKey('old')
    await oldStarted
    await service.setApiKey('new')
    await Bun.sleep(5)
    expect(service.getProxyStatus()).toEqual({ state: 'ready', toolCount: 1 })
    finishOld()
    await first
    await Bun.sleep(5)

    expect(service.getProxyStatus()).toEqual({ state: 'ready', toolCount: 1 })
    expect(service.buildAiSdkToolSet().gmail_search).toBeDefined()
    await service.stop()
  })
})
