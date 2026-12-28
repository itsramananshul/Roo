import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { tabOwnershipOf } from '@roo/browser-core/core/tab-ownership'
import type { UIMessageChunk } from 'ai'
import * as _ai from 'ai'
import type { KlavisProxyStatus } from '../../../src/api/services/klavis'

interface MockMessage {
  id: string
  role: 'user' | 'assistant'
  parts: Array<{ type: 'text'; text: string }>
}

interface MockAgent {
  toolLoopAgent: object
  toolNames: Set<string>
  messages: MockMessage[]
  appendUserMessage(text: string): void
  dispose(): Promise<void>
}

interface StoredSession {
  agent: MockAgent
  scheduledPageId?: number
}

const ROO_TARGET = { type: 'browseros', providerId: 'browseros' } as const

interface StreamResponseOptions {
  uiMessages?: MockMessage[]
  abortSignal?: AbortSignal
  onFinish(args: { messages: MockMessage[] }): Promise<void>
}

let agentToReturn: MockAgent | undefined
let streamResponseHandler:
  | ((options: StreamResponseOptions) => Promise<Response>)
  | undefined

const createAgentSpy = mock(async (config: unknown) => {
  if (!agentToReturn) {
    throw new Error(`No mock agent configured for ${JSON.stringify(config)}`)
  }
  return agentToReturn
})

const createAgentUIStreamSpy = mock(async (options: StreamResponseOptions) => {
  if (!streamResponseHandler) {
    throw new Error('No stream response handler configured')
  }
  const response = await streamResponseHandler(options)
  const reader = response.body?.getReader()
  const decoder = new TextDecoder()
  return new ReadableStream<UIMessageChunk>({
    async pull(controller) {
      if (!reader) {
        controller.close()
        return
      }
      const { done, value } = await reader.read()
      if (done) {
        controller.close()
        return
      }
      controller.enqueue({
        type: 'text-delta',
        id: 'mock-answer',
        delta: decoder.decode(value),
      })
    },
    async cancel(reason) {
      await reader?.cancel(reason)
    },
  })
})

const resolveLLMConfigSpy = mock(async () => ({
  provider: 'openai',
  model: 'gpt-5',
  apiKey: 'test-key',
}))

// Spread the real `ai` module so other test files in the same
// bun-test process that import { tool } / { UIMessage } / etc. from
// `ai` still get real exports. Without the spread, this partial mock
// wipes the `ai` module in Bun's process-scoped mock registry and
// unrelated files blow up at load with `SyntaxError: Export named
// 'tool' not found in module .../ai/dist/index.mjs`. Reproducible on
// Linux CI's file-load order but benign on macOS APFS. See the
// 2026-07-17 test reliability audit for the failure mechanism.
mock.module('ai', () => ({
  ..._ai,
  createAgentUIStream: createAgentUIStreamSpy,
}))

mock.module('../../../src/agent/ai-sdk-agent', () => ({
  AiSdkAgent: {
    create: createAgentSpy,
  },
}))

// A module factory is a total replacement: anything it omits disappears for
// every file that imports this module afterwards, and bun's registry is
// process wide, so the failure surfaces somewhere else entirely and only when
// file ordering puts that file second. Re-export the real module and override
// the one function under test.
import * as llmConfigModule from '../../../src/lib/clients/llm/config'

mock.module('../../../src/lib/clients/llm/config', () => ({
  ...llmConfigModule,
  resolveLLMConfig: resolveLLMConfigSpy,
}))

mock.module('../../../src/lib/logger', () => ({
  logger: {
    error: mock(() => {}),
    info: mock(() => {}),
    warn: mock(() => {}),
    debug: mock(() => {}),
  },
}))

const { ChatService: RealChatService } = await import(
  '../../../src/api/services/chat-service'
)
const { ServerActivity } = await import(
  '../../../src/api/services/server-activity'
)
const { BrowserMcpModule } = await import(
  '../../../src/api/services/mcp/browser-mcp-module'
)
type BrowserMcpModule = InstanceType<typeof BrowserMcpModule>

let leaseSequence = 0
function createBrowserMcpStub() {
  return {
    createLease: mock(() => ({
      token: `test-lease-${++leaseSequence}`,
      updateBrowserContext: mock(() => {}),
      revoke: mock(() => {}),
    })),
  }
}

// Individual tests only specify dependencies relevant to their behavior. Keep
// the new authoritative runtime seam real at the constructor boundary without
// repeating an unrelated lease stub in every fixture.
const ChatService = class extends RealChatService {
  constructor(deps: ConstructorParameters<typeof RealChatService>[0]) {
    super({
      serverPort: 32123,
      browserMcp: createBrowserMcpStub() as never,
      ...deps,
    })
  }
}

function createKlavisStub(
  getStatus: () => KlavisProxyStatus = () => ({
    state: 'stopped',
  }),
) {
  return {
    getProxyStatus: getStatus,
    buildAiSdkToolSet: mock(() => ({})),
    registerMcpTools: mock(() => {}),
  }
}

function createSessionStore() {
  const sessions = new Map<string, StoredSession>()
  return {
    get(conversationId: string) {
      return sessions.get(conversationId)
    },
    set(conversationId: string, session: StoredSession) {
      sessions.set(conversationId, session)
    },
    remove(conversationId: string) {
      return sessions.delete(conversationId)
    },
    async delete(conversationId: string) {
      const session = sessions.get(conversationId)
      if (!session) return false
      await session.agent.dispose()
      sessions.delete(conversationId)
      return true
    },
    count() {
      return sessions.size
    },
  }
}

function createFakeAgent() {
  const messages: MockMessage[] = []
  return {
    toolLoopAgent: {},
    toolNames: new Set<string>(),
    messages,
    appendUserMessage(text: string) {
      // Mirror production's id-per-call: a hardcoded constant would
      // collide on repeat calls in the same agent instance and corrupt
      // the id-diff logic the ACP onFinish branch relies on.
      this.messages.push({
        id: crypto.randomUUID(),
        role: 'user',
        parts: [{ type: 'text', text }],
      })
    },
    customMcpToolsChanged: mock(async () => false),
    dispose: mock(async () => {}),
  }
}

describe('ChatService activity tracking', () => {
  it('stays busy when a subscriber disconnects and idles on explicit stop', async () => {
    resolveLLMConfigSpy.mockImplementation(async () => ({
      provider: 'openai',
      model: 'gpt-5',
      apiKey: 'test-key',
    }))
    const fakeAgent = createFakeAgent()
    agentToReturn = fakeAgent
    streamResponseHandler = async () => {
      const encoder = new TextEncoder()
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode('data: partial\n\n'))
          },
        }),
      )
    }

    const activity = new ServerActivity()
    const browser = {
      resolveTabIds: mock(async () => new Map<number, number>()),
      closePage: mock(async () => {}),
    }
    const service = new ChatService({
      sessionStore: createSessionStore() as never,
      klavis: createKlavisStub() as never,
      browser: browser as never,
      browserSession: { pages: {} } as never,
      serverPort: 32123,
      activity,
    })

    const conversationId = crypto.randomUUID()
    const response = await service.processMessage(
      {
        target: ROO_TARGET,
        persist: false,
        conversationId,
        message: 'stop after the first chunk',
        isScheduledTask: false,
        mode: 'agent',
        origin: 'sidepanel',
        browserContext: {
          activeTab: {
            id: 3,
            url: 'https://example.com',
            title: 'Example',
          },
        },
      } as never,
      new AbortController().signal,
    )

    expect(activity.isBusy()).toBe(true)
    const reader = response.body?.getReader()
    await reader?.read()

    await reader?.cancel()
    expect(activity.isBusy()).toBe(true)

    expect(await service.stop(conversationId)).toBe(true)
    expect(activity.isBusy()).toBe(false)
  })
})

describe('ChatService access mode', () => {
  it('gives the tools of its own agent the mode the chat is in', async () => {
    const fakeAgent = createFakeAgent()
    agentToReturn = fakeAgent
    streamResponseHandler = async ({ onFinish, uiMessages }) => {
      await onFinish({ messages: uiMessages ?? fakeAgent.messages })
      return new Response('ok')
    }
    const browserMcp = createBrowserMcpStub()
    const service = new ChatService({
      sessionStore: createSessionStore() as never,
      klavis: createKlavisStub() as never,
      browser: {
        resolveTabIds: mock(async () => new Map<number, number>()),
        closePage: mock(async () => {}),
      } as never,
      browserMcp: browserMcp as never,
      serverPort: 32123,
      conversationStore: { getAccessMode: async () => undefined } as never,
      runStates: {
        get: async () => undefined,
        finish: async () => {},
      } as never,
    })
    for (const accessMode of ['manual', 'full', 'auto'] as const) {
      const response = await service.processMessage(
        {
          target: ROO_TARGET,
          persist: false,
          conversationId: crypto.randomUUID(),
          message: 'hello',
          isScheduledTask: false,
          accessMode,
          mode: 'agent',
          origin: 'sidepanel',
        } as never,
        new AbortController().signal,
      )
      await response.text()
      const [input] = browserMcp.createLease.mock.calls.at(-1) as unknown as [
        { accessMode?: string },
      ]
      expect(input.accessMode).toBe(accessMode)
    }
  })
})

describe('ChatService scheduled task page lifecycle', () => {
  it('creates and cleans up a background page without creating a window', async () => {
    const fakeAgent = createFakeAgent()
    agentToReturn = fakeAgent
    streamResponseHandler = async ({ onFinish, uiMessages }) => {
      await onFinish({ messages: uiMessages ?? fakeAgent.messages })
      return new Response('ok')
    }

    const browser = {
      newPage: mock(async () => 77),
      listPages: mock(async () => [
        {
          pageId: 77,
          windowId: 11,
        },
      ]),
      closePage: mock(async () => {}),
      createWindow: mock(async () => ({ windowId: 11 })),
      closeWindow: mock(async () => {}),
      resolveTabIds: mock(async () => new Map<number, number>()),
    }
    const sessionStore = createSessionStore()
    const service = new ChatService({
      sessionStore: sessionStore as never,
      klavis: createKlavisStub() as never,
      browser: browser as never,
      registry: {} as never,
    })

    await service.processMessage(
      {
        target: ROO_TARGET,
        persist: false,
        conversationId: crypto.randomUUID(),
        message: 'Run the scheduled task',
        isScheduledTask: true,
        mode: 'agent',
        origin: 'sidepanel',
        browserContext: {
          windowId: 9,
          activeTab: {
            id: 3,
            url: 'https://example.com',
            title: 'Example',
          },
          selectedTabs: [{ id: 4 }],
          enabledMcpServers: ['slack'],
        },
      } as never,
      new AbortController().signal,
    )

    expect(browser.newPage).toHaveBeenCalledWith('about:blank', {
      background: true,
    })
    expect(browser.createWindow).not.toHaveBeenCalled()
    expect(browser.closePage).toHaveBeenCalledWith(77)
    expect(browser.closeWindow).not.toHaveBeenCalled()

    const createArgs = createAgentSpy.mock.calls.at(-1)?.[0] as {
      browserContext?: {
        windowId?: number
        selectedTabs?: unknown[]
        activeTab?: {
          id: number
          pageId: number
          url: string
          title: string
        }
        enabledMcpServers?: string[]
      }
    }
    expect(createArgs.browserContext?.windowId).toBe(11)
    expect(createArgs.browserContext?.selectedTabs).toBeUndefined()
    expect(createArgs.browserContext?.activeTab).toEqual({
      id: 77,
      pageId: 77,
      url: 'about:blank',
      title: 'Scheduled Task',
    })
    expect(createArgs.browserContext?.enabledMcpServers).toEqual(['slack'])
  })

  it('deleteSession closes the tracked scheduled page', async () => {
    const fakeAgent = createFakeAgent()
    const sessionStore = createSessionStore()
    const browser = {
      closePage: mock(async () => {}),
    }
    const conversationId = crypto.randomUUID()

    sessionStore.set(conversationId, {
      agent: fakeAgent,
      scheduledPageId: 33,
    })

    const service = new ChatService({
      sessionStore: sessionStore as never,
      klavis: createKlavisStub() as never,
      browser: browser as never,
      registry: {} as never,
    })

    const result = await service.deleteSession(conversationId)

    expect(result).toEqual({ deleted: true, sessionCount: 0 })
    expect(browser.closePage).toHaveBeenCalledWith(33)
    expect(fakeAgent.dispose).toHaveBeenCalledTimes(1)
  })

  it('keeps the scheduled page context when metadata lookup fails', async () => {
    const fakeAgent = createFakeAgent()
    agentToReturn = fakeAgent
    streamResponseHandler = async ({ onFinish, uiMessages }) => {
      await onFinish({ messages: uiMessages ?? fakeAgent.messages })
      return new Response('ok')
    }

    const browser = {
      newPage: mock(async () => 88),
      listPages: mock(async () => {
        throw new Error('CDP lookup failed')
      }),
      closePage: mock(async () => {}),
      resolveTabIds: mock(async () => new Map<number, number>()),
    }
    const sessionStore = createSessionStore()
    const service = new ChatService({
      sessionStore: sessionStore as never,
      klavis: createKlavisStub() as never,
      browser: browser as never,
      registry: {} as never,
    })

    await service.processMessage(
      {
        target: ROO_TARGET,
        persist: false,
        conversationId: crypto.randomUUID(),
        message: 'Run the scheduled task',
        isScheduledTask: true,
        mode: 'agent',
        origin: 'sidepanel',
        browserContext: {
          activeTab: {
            id: 3,
            url: 'https://example.com',
            title: 'Example',
          },
        },
      } as never,
      new AbortController().signal,
    )

    const createArgs = createAgentSpy.mock.calls.at(-1)?.[0] as {
      browserContext?: {
        windowId?: number
        activeTab?: {
          id: number
          pageId: number
          url: string
          title: string
        }
      }
    }
    expect(createArgs.browserContext?.windowId).toBeUndefined()
    expect(createArgs.browserContext?.activeTab).toEqual({
      id: 88,
      pageId: 88,
      url: 'about:blank',
      title: 'Scheduled Task',
    })
    expect(browser.closePage).toHaveBeenCalledWith(88)
  })
})

describe('ChatService browser tool config', () => {
  it('passes fresh lease tokens into new and rebuilt agent sessions', async () => {
    const firstAgent = createFakeAgent()
    const secondAgent = createFakeAgent()
    agentToReturn = firstAgent
    streamResponseHandler = async ({ onFinish, uiMessages }) => {
      await onFinish({ messages: uiMessages ?? [] })
      return new Response('ok')
    }

    let klavisStatus: KlavisProxyStatus = { state: 'connecting' }
    const browser = {
      resolveTabIds: mock(
        async (tabIds: number[]) =>
          new Map(tabIds.map((tabId) => [tabId, tabId + 100])),
      ),
      closePage: mock(async () => {}),
    }
    const service = new ChatService({
      sessionStore: createSessionStore() as never,
      klavis: createKlavisStub(() => klavisStatus) as never,
      browser: browser as never,
      browserSession: { pages: {} } as never,
    })
    const createCallsBefore = createAgentSpy.mock.calls.length
    const request = {
      target: ROO_TARGET,
      persist: false,
      conversationId: crypto.randomUUID(),
      message: 'check integrations',
      isScheduledTask: false,
      mode: 'agent',
      origin: 'sidepanel',
      browserContext: {
        activeTab: {
          id: 3,
          url: 'https://example.com',
          title: 'Example',
        },
        enabledMcpServers: ['slack'],
      },
    } as never

    await service.processMessage(request, new AbortController().signal)

    agentToReturn = secondAgent
    klavisStatus = { state: 'ready', toolCount: 0 }

    await service.processMessage(
      { ...request, message: 'check integrations again' },
      new AbortController().signal,
    )

    const createCalls = createAgentSpy.mock.calls.slice(createCallsBefore)
    expect(createCalls).toHaveLength(2)
    for (const [config] of createCalls) {
      expect(config).toMatchObject({
        serverPort: 32123,
        browserToolLeaseToken: expect.stringContaining('test-lease-'),
      })
      expect(config).not.toHaveProperty('browserSession')
    }
    const leaseTokens = createCalls.map(
      ([config]) =>
        (config as { browserToolLeaseToken: string }).browserToolLeaseToken,
    )
    expect(leaseTokens[0]).not.toBe(leaseTokens[1])
  })
})

describe('ChatService Klavis session rebuilds', () => {
  it('rebuilds a managed-app session when Klavis becomes ready', async () => {
    const firstAgent = createFakeAgent()
    const secondAgent = createFakeAgent()
    agentToReturn = firstAgent
    let lastPromptUiMessages: MockMessage[] | undefined
    streamResponseHandler = async ({ onFinish, uiMessages }) => {
      lastPromptUiMessages = uiMessages
      await onFinish({ messages: uiMessages ?? [] })
      return new Response('ok')
    }

    let klavisStatus: KlavisProxyStatus = { state: 'connecting' }
    const browser = {
      resolveTabIds: mock(
        async (tabIds: number[]) =>
          new Map(tabIds.map((tabId) => [tabId, tabId + 100])),
      ),
      closePage: mock(async () => {}),
    }
    const sessionStore = createSessionStore()
    const service = new ChatService({
      sessionStore: sessionStore as never,
      klavis: createKlavisStub(() => klavisStatus) as never,
      browser: browser as never,
      registry: {} as never,
    })
    const createCallsBefore = createAgentSpy.mock.calls.length
    const conversationId = crypto.randomUUID()
    const request = {
      target: ROO_TARGET,
      persist: false,
      conversationId,
      message: 'check integrations',
      isScheduledTask: false,
      mode: 'agent',
      origin: 'sidepanel',
      browserContext: {
        activeTab: {
          id: 3,
          url: 'https://example.com',
          title: 'Example',
        },
        enabledMcpServers: ['slack'],
      },
    } as never

    await service.processMessage(request, new AbortController().signal)

    agentToReturn = secondAgent
    klavisStatus = { state: 'ready', toolCount: 0 }

    await service.processMessage(
      { ...request, message: 'check integrations again' },
      new AbortController().signal,
    )

    expect(createAgentSpy.mock.calls.length - createCallsBefore).toBe(2)
    expect(firstAgent.dispose).toHaveBeenCalledTimes(1)
    const firstCreateConfig = createAgentSpy.mock.calls[
      createCallsBefore
    ]?.[0] as { outputFileAccess?: unknown } | undefined
    const secondCreateConfig = createAgentSpy.mock.calls[
      createCallsBefore + 1
    ]?.[0] as { outputFileAccess?: unknown } | undefined
    expect(firstCreateConfig?.outputFileAccess).toBeDefined()
    expect(secondCreateConfig?.outputFileAccess).toBe(
      firstCreateConfig?.outputFileAccess,
    )

    expect(secondAgent.messages).toHaveLength(2)
    const persistedRebuiltMessage =
      secondAgent.messages[1]?.parts[0]?.text ?? ''
    expect(persistedRebuiltMessage).toBe('check integrations again')

    const promptRebuiltMessage =
      lastPromptUiMessages?.at(-1)?.parts[0]?.text ?? ''
    expect(promptRebuiltMessage).toContain(
      'Klavis app integration tools are now available for the following connected apps: slack.',
    )
    expect(promptRebuiltMessage).not.toContain('klavis:connecting')
    expect(promptRebuiltMessage).not.toContain('klavis:ready')
  })

  it('does not rebuild a session with no enabled managed apps when Klavis connects', async () => {
    const firstAgent = createFakeAgent()
    const secondAgent = createFakeAgent()
    agentToReturn = firstAgent
    streamResponseHandler = async ({ onFinish, uiMessages }) => {
      await onFinish({ messages: uiMessages ?? [] })
      return new Response('ok')
    }

    let klavisStatus: KlavisProxyStatus = { state: 'connecting' }
    const browser = {
      resolveTabIds: mock(
        async (tabIds: number[]) =>
          new Map(tabIds.map((tabId) => [tabId, tabId + 200])),
      ),
      closePage: mock(async () => {}),
    }
    const sessionStore = createSessionStore()
    const service = new ChatService({
      sessionStore: sessionStore as never,
      klavis: createKlavisStub(() => klavisStatus) as never,
      browser: browser as never,
      registry: {} as never,
    })
    const createCallsBefore = createAgentSpy.mock.calls.length
    const conversationId = crypto.randomUUID()
    const request = {
      target: ROO_TARGET,
      persist: false,
      conversationId,
      message: 'check browser only',
      isScheduledTask: false,
      mode: 'agent',
      origin: 'sidepanel',
      browserContext: {
        activeTab: {
          id: 5,
          url: 'https://example.com',
          title: 'Example',
        },
      },
    } as never

    await service.processMessage(request, new AbortController().signal)

    agentToReturn = secondAgent
    klavisStatus = { state: 'ready', toolCount: 0 }

    await service.processMessage(
      { ...request, message: 'check browser only again' },
      new AbortController().signal,
    )

    expect(createAgentSpy.mock.calls.length - createCallsBefore).toBe(1)
    expect(firstAgent.dispose).not.toHaveBeenCalled()
    expect(firstAgent.messages).toHaveLength(2)
  })
})

describe('ChatService single mode', () => {
  // There is one mode. Older clients, stored actions and scheduled jobs still
  // send `mode: 'chat'`; the server accepts it and runs the same full agent.

  // resolveLLMConfigSpy is module-scoped and shared with every other describe
  // in this file. Pin it per test rather than inheriting whatever the last one
  // happened to leave behind.
  beforeEach(() => {
    resolveLLMConfigSpy.mockImplementation(async () => ({
      provider: 'openai',
      model: 'gpt-5',
      apiKey: 'test-key',
    }))
  })

  function createRealBrowserMcp() {
    return new BrowserMcpModule({
      version: 'test',
      browserSession: { pages: { getTabId: () => undefined } } as never,
      conversationRuns: { activeRun: () => undefined } as never,
      tabGroups: { addCreatedPages: () => {} },
    })
  }

  function createModeService(browserMcp = createRealBrowserMcp()) {
    const browser = {
      resolveTabIds: mock(
        async (tabIds: number[]) =>
          new Map(tabIds.map((tabId) => [tabId, tabId + 100])),
      ),
      closePage: mock(async () => {}),
    }
    const service = new ChatService({
      sessionStore: createSessionStore() as never,
      klavis: createKlavisStub() as never,
      browser: browser as never,
      registry: {} as never,
      browserMcp: browserMcp as never,
    })
    return { service, browserMcp }
  }

  function modeRequest(conversationId: string, mode?: 'chat' | 'agent') {
    return {
      target: ROO_TARGET,
      conversationId,
      message: 'please open a new tab and go to github.com',
      isScheduledTask: false,
      ...(mode ? { mode } : {}),
      origin: 'newtab',
      // These cases are about the tool set, not history.
      persist: false,
      browserContext: {
        activeTab: { id: 3, url: 'https://example.com', title: 'Example' },
      },
    } as never
  }

  function toolNamesFor(browserMcp: BrowserMcpModule, leaseToken: string) {
    const server = browserMcp.createMcpServer({ leaseToken }) as unknown as {
      _registeredTools: Record<string, unknown>
    }
    return Object.keys(server._registeredTools).sort()
  }

  function lastCreateConfig() {
    return createAgentSpy.mock.calls.at(-1)?.[0] as {
      browserToolLeaseToken: string
      resolvedConfig: Record<string, unknown>
    }
  }

  it('gives a legacy mode chat request the full tool catalogue and the same agent config as agent mode', async () => {
    streamResponseHandler = async ({ onFinish, uiMessages }) => {
      await onFinish({ messages: uiMessages ?? [] })
      return new Response('ok')
    }
    const { service, browserMcp } = createModeService()

    agentToReturn = createFakeAgent()
    await service.processMessage(
      modeRequest(crypto.randomUUID(), 'chat'),
      new AbortController().signal,
    )
    const chatCall = lastCreateConfig()

    agentToReturn = createFakeAgent()
    await service.processMessage(
      modeRequest(crypto.randomUUID(), 'agent'),
      new AbortController().signal,
    )
    const agentCall = lastCreateConfig()

    // The lease the agent connects with serves every browser tool, including
    // the ones that act, not the read-only subset.
    const chatTools = toolNamesFor(browserMcp, chatCall.browserToolLeaseToken)
    const fullTools = toolNamesFor(browserMcp, agentCall.browserToolLeaseToken)
    expect(chatTools).toEqual(fullTools)
    for (const name of ['act', 'navigate', 'run', 'upload']) {
      expect(chatTools).toContain(name)
    }
    const readOnlyTools = Object.keys(
      (
        browserMcp.createMcpServer({ requestedReadOnly: true }) as unknown as {
          _registeredTools: Record<string, unknown>
        }
      )._registeredTools,
    )
    expect(chatTools.length).toBeGreaterThan(readOnlyTools.length)

    // The agent's toolset, filesystem access, nudges and system prompt are all
    // derived from this config, so identical configs mean the unified prompt.
    expect('chatMode' in chatCall.resolvedConfig).toBe(false)
    const { conversationId: _chatId, ...chatConfig } = chatCall.resolvedConfig
    const { conversationId: _agentId, ...agentConfig } =
      agentCall.resolvedConfig
    expect(chatConfig).toEqual(agentConfig)
  })

  it('does not rebuild or announce a mode switch when the legacy field changes', async () => {
    const firstAgent = createFakeAgent()
    agentToReturn = firstAgent
    let lastPromptUiMessages: MockMessage[] | undefined
    streamResponseHandler = async ({ onFinish, uiMessages }) => {
      lastPromptUiMessages = uiMessages
      await onFinish({ messages: uiMessages ?? [] })
      return new Response('ok')
    }

    const { service } = createModeService()
    const createCallsBefore = createAgentSpy.mock.calls.length
    const conversationId = crypto.randomUUID()

    // Each turn is read to the end so the next one is admitted, not refused
    // as a concurrent run.
    for (const mode of ['chat', 'agent', undefined] as const) {
      const response = await service.processMessage(
        modeRequest(conversationId, mode),
        new AbortController().signal,
      )
      expect(response.status).toBe(200)
      await response.text()
    }

    expect(createAgentSpy.mock.calls.length - createCallsBefore).toBe(1)
    expect(firstAgent.dispose).not.toHaveBeenCalled()
    const promptText = lastPromptUiMessages?.at(-1)?.parts[0]?.text ?? ''
    expect(promptText).not.toContain('switched to')
    expect(promptText).not.toContain('chat mode')
  })
})

describe('ChatService single-rebuild reconciliation', () => {
  beforeEach(() => {
    resolveLLMConfigSpy.mockImplementation(async () => ({
      provider: 'openai',
      model: 'gpt-5',
      apiKey: 'test-key',
    }))
  })

  function makeService(getKlavis: () => KlavisProxyStatus) {
    const browser = {
      resolveTabIds: mock(
        async (tabIds: number[]) =>
          new Map(tabIds.map((tabId) => [tabId, tabId + 100])),
      ),
      closePage: mock(async () => {}),
    }
    return new ChatService({
      sessionStore: createSessionStore() as never,
      klavis: createKlavisStub(getKlavis) as never,
      browser: browser as never,
      registry: {} as never,
    })
  }

  function captureStreamPrompt() {
    const captured: { prompt?: MockMessage[] } = {}
    streamResponseHandler = async ({ onFinish, uiMessages }) => {
      captured.prompt = uiMessages
      await onFinish({ messages: uiMessages ?? [] })
      return new Response('ok')
    }
    return captured
  }

  it('rebuilds once for an MCP change and ignores the legacy mode field', async () => {
    const firstAgent = createFakeAgent()
    const secondAgent = createFakeAgent()
    agentToReturn = firstAgent
    const captured = captureStreamPrompt()

    let klavis: KlavisProxyStatus = { state: 'connecting' }
    const service = makeService(() => klavis)
    const before = createAgentSpy.mock.calls.length
    const conversationId = crypto.randomUUID()
    const base = {
      target: ROO_TARGET,
      persist: false,
      conversationId,
      isScheduledTask: false,
      origin: 'newtab',
      browserContext: {
        activeTab: { id: 3, url: 'https://example.com', title: 'Example' },
        enabledMcpServers: ['slack'],
      },
    }

    await service.processMessage(
      { ...base, message: 'hi', mode: 'chat' } as never,
      new AbortController().signal,
    )
    agentToReturn = secondAgent
    klavis = { state: 'ready', toolCount: 0 }
    await service.processMessage(
      { ...base, message: 'now act', mode: 'agent' } as never,
      new AbortController().signal,
    )

    expect(createAgentSpy.mock.calls.length - before).toBe(2)
    expect(firstAgent.dispose).toHaveBeenCalledTimes(1)

    const text = captured.prompt?.at(-1)?.parts[0]?.text ?? ''
    expect(text).toContain(
      'Klavis app integration tools are now available for the following connected apps: slack.',
    )
    expect(text).not.toContain('switched to')
  })

  it('rebuilds an open chat when its key or model settings change, and only then', async () => {
    const agents = [createFakeAgent(), createFakeAgent(), createFakeAgent()]
    captureStreamPrompt()
    const service = makeService(() => ({ state: 'stopped' }))
    const before = createAgentSpy.mock.calls.length
    const base = {
      target: ROO_TARGET,
      persist: false,
      conversationId: crypto.randomUUID(),
      isScheduledTask: false,
      origin: 'newtab',
      browserContext: {},
    }
    const send = (message: string) =>
      service.processMessage(
        { ...base, message } as never,
        new AbortController().signal,
      )

    agentToReturn = agents[0]
    await send('first')
    await send('same settings')
    expect(createAgentSpy.mock.calls.length - before).toBe(1)

    resolveLLMConfigSpy.mockImplementation(async () => ({
      provider: 'openai',
      model: 'gpt-5',
      apiKey: 'replacement-key',
    }))
    agentToReturn = agents[1]
    await send('after replacing the key')
    expect(createAgentSpy.mock.calls.length - before).toBe(2)
    expect(createAgentSpy.mock.calls.at(-1)?.[0]).toMatchObject({
      resolvedConfig: { apiKey: 'replacement-key' },
    })
    expect(agents[0]?.dispose).toHaveBeenCalledTimes(1)

    resolveLLMConfigSpy.mockImplementation(async () => ({
      provider: 'openai',
      model: 'gpt-5.5',
      apiKey: 'replacement-key',
    }))
    agentToReturn = agents[2]
    await send('after changing the model')
    expect(createAgentSpy.mock.calls.length - before).toBe(3)
    expect(agents[2]?.messages.length).toBeGreaterThan(1)
  })

  it('connects a workspace with full filesystem notice even when legacy mode chat is sent', async () => {
    const firstAgent = createFakeAgent()
    const secondAgent = createFakeAgent()
    agentToReturn = firstAgent
    const captured = captureStreamPrompt()

    const service = makeService(() => ({ state: 'stopped' }))
    const before = createAgentSpy.mock.calls.length
    const conversationId = crypto.randomUUID()
    const base = {
      target: ROO_TARGET,
      persist: false,
      conversationId,
      isScheduledTask: false,
      origin: 'newtab',
      browserContext: {
        activeTab: { id: 3, url: 'https://example.com', title: 'Example' },
      },
    }

    await service.processMessage(
      { ...base, message: 'hi', mode: 'agent' } as never,
      new AbortController().signal,
    )
    agentToReturn = secondAgent
    await service.processMessage(
      {
        ...base,
        message: 'restrict me',
        mode: 'chat',
        userWorkingDir: '/ws',
      } as never,
      new AbortController().signal,
    )

    expect(createAgentSpy.mock.calls.length - before).toBe(2)
    expect(firstAgent.dispose).toHaveBeenCalledTimes(1)

    const text = captured.prompt?.at(-1)?.parts[0]?.text ?? ''
    expect(text).toContain(
      'The user connected a workspace during this conversation. Filesystem tools are now available. Working directory: /ws',
    )
    expect(text).not.toContain('chat mode')
  })

  it('keeps the workspace notice when MCP servers also change in the same turn', async () => {
    const firstAgent = createFakeAgent()
    const secondAgent = createFakeAgent()
    agentToReturn = firstAgent
    const captured = captureStreamPrompt()

    let klavis: KlavisProxyStatus = { state: 'connecting' }
    const service = makeService(() => klavis)
    const before = createAgentSpy.mock.calls.length
    const conversationId = crypto.randomUUID()
    const base = {
      target: ROO_TARGET,
      persist: false,
      conversationId,
      isScheduledTask: false,
      origin: 'newtab',
      browserContext: {
        activeTab: { id: 3, url: 'https://example.com', title: 'Example' },
        enabledMcpServers: ['slack'],
      },
    }

    await service.processMessage(
      { ...base, message: 'hi', mode: 'agent' } as never,
      new AbortController().signal,
    )
    agentToReturn = secondAgent
    klavis = { state: 'ready', toolCount: 0 }
    await service.processMessage(
      {
        ...base,
        message: 'connect a workspace',
        mode: 'agent',
        userWorkingDir: '/ws',
      } as never,
      new AbortController().signal,
    )

    expect(createAgentSpy.mock.calls.length - before).toBe(2)
    expect(firstAgent.dispose).toHaveBeenCalledTimes(1)

    const text = captured.prompt?.at(-1)?.parts[0]?.text ?? ''
    expect(text).toContain(
      'Klavis app integration tools are now available for the following connected apps: slack.',
    )
    expect(text).toContain(
      'The user connected a workspace during this conversation. Filesystem tools are now available. Working directory: /ws',
    )
  })
})

describe('ChatService history persistence', () => {
  beforeEach(() => {
    resolveLLMConfigSpy.mockImplementation(async () => ({
      provider: 'openai',
      model: 'gpt-5',
      apiKey: 'test-key',
    }))
  })

  function persistenceBrowser() {
    return {
      resolveTabIds: mock(async () => new Map<number, number>()),
      closePage: mock(async () => {}),
    }
  }

  function rooRequest(conversationId: string, persist: boolean) {
    return {
      target: ROO_TARGET,
      conversationId,
      message: 'hello',
      isScheduledTask: false,
      mode: 'agent',
      origin: 'sidepanel',
      persist,
      browserContext: {
        activeTab: { id: 3, url: 'https://example.com', title: 'Example' },
      },
    } as never
  }

  it('hydrates from and persists to the store in local mode', async () => {
    const agent = createFakeAgent()
    agentToReturn = agent
    streamResponseHandler = async ({ onFinish }) => {
      // A completed turn ends with the assistant reply.
      await onFinish({
        messages: [
          ...agent.messages,
          {
            id: crypto.randomUUID(),
            role: 'assistant',
            parts: [{ type: 'text', text: 'hi there' }],
          },
        ],
      })
      return new Response('ok')
    }
    const conversationStore = {
      get: mock(async () => ({
        id: 'stored',
        messages: [
          {
            id: 'old',
            role: 'user',
            parts: [{ type: 'text', text: 'earlier' }],
          },
        ],
        targetType: 'browseros',
        lastMessagedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      })),
      save: mock(async () => ({
        id: 'stored',
        targetType: 'browseros',
        lastMessagedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      })),
    }
    const service = new ChatService({
      sessionStore: createSessionStore() as never,
      klavis: createKlavisStub() as never,
      browser: persistenceBrowser() as never,
      conversationStore: conversationStore as never,
    })
    const conversationId = crypto.randomUUID()

    await service.processMessage(
      rooRequest(conversationId, true),
      new AbortController().signal,
    )

    expect(conversationStore.get).toHaveBeenCalledWith(conversationId)
    expect(agent.messages[0]?.parts[0]?.text).toBe('earlier')
    const saved = conversationStore.save.mock.calls.at(-1)?.[0] as
      | { id: string; targetType: string; messages: { role: string }[] }
      | undefined
    expect(saved?.id).toBe(conversationId)
    expect(saved?.targetType).toBe('browseros')
    expect(saved?.messages.map(({ role }) => role)).toEqual([
      'user',
      'user',
      'assistant',
    ])
  })

  it('keeps the user message when a turn errors', async () => {
    const agent = createFakeAgent()
    agentToReturn = agent
    // The stream errored before any output: onFinish reports the history
    // ending on the user message, with no assistant reply appended.
    streamResponseHandler = async ({ onFinish }) => {
      await onFinish({ messages: agent.messages })
      return new Response('ok')
    }
    const conversationStore = {
      get: mock(async () => null),
      save: mock(async () => ({
        id: 'stored',
        targetType: 'browseros',
        lastMessagedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      })),
    }
    const sessionStore = createSessionStore()
    const conversationId = crypto.randomUUID()
    const service = new ChatService({
      sessionStore: sessionStore as never,
      klavis: createKlavisStub() as never,
      browser: persistenceBrowser() as never,
      conversationStore: conversationStore as never,
    })

    await service.processMessage(
      rooRequest(conversationId, true),
      new AbortController().signal,
    )

    // Nothing answered it, but a reload still shows what the user wrote.
    const saved = conversationStore.save.mock.calls.at(-1) as unknown as
      | [{ messages: { role: string }[] }]
      | undefined
    expect(saved?.[0].messages.map(({ role }) => role)).toEqual(['user'])
    expect(sessionStore.get(conversationId)).toBeDefined()
  })

  it('never saves, takes nothing from the store and seeds from previousConversation in cloud mode', async () => {
    const agent = createFakeAgent()
    agentToReturn = agent
    streamResponseHandler = async ({ onFinish }) => {
      await onFinish({ messages: agent.messages })
      return new Response('ok')
    }
    const conversationStore = {
      // Asked only whether the chat is a saved one, whose files stay.
      get: mock(async () => ({
        id: 'stored',
        messages: [
          { id: 'm', role: 'user', parts: [{ type: 'text', text: 'on disk' }] },
        ],
        targetType: 'browseros',
        lastMessagedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      })),
      save: mock(async () => ({
        id: 'stored',
        targetType: 'browseros',
        lastMessagedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      })),
    }
    const service = new ChatService({
      sessionStore: createSessionStore() as never,
      klavis: createKlavisStub() as never,
      browser: persistenceBrowser() as never,
      conversationStore: conversationStore as never,
    })

    await service.processMessage(
      {
        ...rooRequest(crypto.randomUUID(), false),
        previousConversation: [{ role: 'user', content: 'from client' }],
      } as never,
      new AbortController().signal,
    )

    expect(conversationStore.save).not.toHaveBeenCalled()
    expect(agent.messages.some((m) => m.parts[0]?.text === 'from client')).toBe(
      true,
    )
    expect(JSON.stringify(agent.messages)).not.toContain('on disk')
  })

  it('ignores a stored record whose target is not roo in local mode', async () => {
    const agent = createFakeAgent()
    agentToReturn = agent
    streamResponseHandler = async ({ onFinish }) => {
      await onFinish({ messages: agent.messages })
      return new Response('ok')
    }
    const conversationStore = {
      get: mock(async () => ({
        id: 'stored',
        messages: [
          {
            id: 'foreign',
            role: 'user',
            parts: [{ type: 'text', text: 'acp history' }],
          },
        ],
        targetType: 'claude',
        agentId: 'some-agent',
        lastMessagedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      })),
      save: mock(async () => ({
        id: 'stored',
        targetType: 'browseros',
        lastMessagedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      })),
    }
    const service = new ChatService({
      sessionStore: createSessionStore() as never,
      klavis: createKlavisStub() as never,
      browser: persistenceBrowser() as never,
      conversationStore: conversationStore as never,
    })

    await service.processMessage(
      rooRequest(crypto.randomUUID(), true),
      new AbortController().signal,
    )

    expect(
      agent.messages.every((m) => m.parts[0]?.text !== 'acp history'),
    ).toBe(true)
  })
})

describe('ChatService replaced tab', () => {
  it('keeps the chat tab claim under the new tab id', () => {
    const replaced: number[][] = []
    const session = {
      pages: { replaceTab: (...ids: number[]) => replaced.push(ids) },
    }
    const service = new ChatService({
      sessionStore: createSessionStore() as never,
      browser: { session } as never,
    })
    const ownership = tabOwnershipOf(session)
    const caller = { id: 'conversation:conv-1', label: 'run' }
    ownership.claim(10, caller)
    ownership.grantClose([10], caller.id)

    service.replacePanelTab(10, 11)

    expect(ownership.get(10)).toBeUndefined()
    expect(ownership.get(11)?.ownerId).toBe(caller.id)
    expect(ownership.mayClose(11, caller)).toBe(true)
    expect(replaced).toEqual([[10, 11]])
  })
})
