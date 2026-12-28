/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Runs the real useChatSession hook over a scripted agent server, for tests of
 * what a chat surface sends and shows. Import it before anything that reaches
 * the hook: it installs the DOM, the extension APIs and the module mocks.
 * mock.module is process wide, so a file using this must run on its own (the
 * test runner gives every file its own process).
 */

import { mock } from 'bun:test'
import type { UIMessage } from 'ai'
import { parseHTML } from 'linkedom'
import type { ReactNode } from 'react'
import type { PendingSteer } from './steer-queue.hooks'

const SERVER = 'http://127.0.0.1:1'

const dom = parseHTML('<!doctype html><html><body></body></html>')
Object.assign(globalThis, {
  window: Object.assign(dom.window, {
    event: undefined,
    // For the notices, which measure themselves.
    getComputedStyle: () => ({ direction: 'ltr' }),
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  }),
  document: dom.document,
  requestAnimationFrame: (run: () => void) => setTimeout(run, 0),
  cancelAnimationFrame: clearTimeout,
  HTMLElement: dom.HTMLElement,
  HTMLIFrameElement: dom.HTMLIFrameElement ?? class {},
  Node: dom.Node,
  location: new URL('chrome-extension://roo/sidepanel.html?tabId=7'),
  IS_REACT_ACT_ENVIRONMENT: true,
})

type StorageListener = (
  changes: Record<string, { newValue?: unknown; oldValue?: unknown }>,
) => void

/** Milliseconds a storage read takes, for tests racing an opening panel. */
export const storageTiming = { getMs: 0 }

function storageArea() {
  const values = new Map<string, unknown>()
  const listeners = new Set<StorageListener>()
  const change = (key: string, newValue: unknown) => {
    const oldValue = values.get(key)
    if (newValue === undefined) values.delete(key)
    else values.set(key, structuredClone(newValue))
    for (const listener of listeners)
      listener({ [key]: { newValue, oldValue } })
  }
  return {
    get: async (keys?: string | string[] | null) => {
      const delay = storageTiming.getMs
      if (delay > 0) await Bun.sleep(delay)
      const wanted =
        keys == null ? [...values.keys()] : Array.isArray(keys) ? keys : [keys]
      return Object.fromEntries(
        wanted
          .filter((key) => values.has(key))
          .map((key) => [key, structuredClone(values.get(key))]),
      )
    },
    set: async (items: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(items)) change(key, value)
    },
    remove: async (keys: string | string[]) => {
      for (const key of [keys].flat()) change(key, undefined)
    },
    onChanged: {
      addListener: (listener: StorageListener) => listeners.add(listener),
      removeListener: (listener: StorageListener) => listeners.delete(listener),
    },
  }
}

/** The tab the panel belongs to, and whether its window is incognito. */
export const browserState = { incognito: false }

type TabUpdatedListener = (
  tabId: number,
  changeInfo: chrome.tabs.OnUpdatedInfo,
  tab: chrome.tabs.Tab,
) => void
const tabUpdatedListeners = new Set<TabUpdatedListener>()

const chromeFake = {
  runtime: { id: 'roo' },
  storage: { local: storageArea(), session: storageArea() },
  windows: {
    getCurrent: async () => ({ incognito: browserState.incognito }),
  },
  tabs: {
    get: async (id: number) => ({ id, windowId: 1, url: 'https://a.test/' }),
    query: async () => [{ id: 7, windowId: 1, url: 'https://a.test/' }],
    onUpdated: {
      addListener: (listener: TabUpdatedListener) =>
        tabUpdatedListeners.add(listener),
      removeListener: (listener: TabUpdatedListener) =>
        tabUpdatedListeners.delete(listener),
    },
  },
}
Object.assign(globalThis, { chrome: chromeFake, browser: chromeFake })

/** The browser's locks, which every open view shares. */
const heldLocks = new Set<string>()
Object.defineProperty(navigator, 'locks', {
  value: {
    request: async (name: string, whileHeld: () => Promise<void>) => {
      heldLocks.add(name)
      await whileHeld()
      heldLocks.delete(name)
    },
    query: async () => ({ held: [...heldLocks].map((name) => ({ name })) }),
  },
})

export const OPENAI = { id: 'openai-1', type: 'openai', name: 'OpenAI' }
export const CLAUDE = { id: 'claude-1', type: 'claude', name: 'Claude Code' }
/** What Settings has connected, and which one new chats use. */
export const connected = {
  providers: [OPENAI],
  agents: [CLAUDE],
  defaultId: OPENAI.id,
  /** The list is still being read. */
  loading: false,
}

mock.module('@/modules/browser/agent-server-url.helpers', () => ({
  resolveAgentServerUrl: async () => SERVER,
}))
mock.module('@/modules/browser/agent-server-url.hooks', () => ({
  useAgentServerUrl: () => ({ baseUrl: SERVER, isLoading: false, error: null }),
}))
mock.module('@/modules/llm-providers/llm-providers.hooks', () => ({
  useLlmProviders: () => ({
    providers: connected.providers,
    selectedProvider: connected.providers[0] ?? null,
    storedDefaultTargetId: connected.defaultId,
    setDefaultProvider: async (id: string) => {
      connected.defaultId = id
    },
    isLoading: connected.loading,
  }),
}))
mock.module('@/modules/agents/agents.hooks', () => ({
  useAcpAgents: () => ({
    agents: connected.agents,
    loading: false,
    settled: true,
  }),
}))
mock.module('@/lib/mcp/mcpServerStorage', () => ({
  useMcpServers: () => ({ servers: [] }),
  mcpServerStorage: { getValue: async () => [] },
}))
mock.module('@/modules/mcp/sync-remote-integrations.hooks', () => ({
  useSyncRemoteIntegrations: () => ({ isSyncing: false, hasSynced: true }),
}))
mock.module('@/lib/personalization/personalizationStorage', () => ({
  usePersonalization: () => ({ personalization: '' }),
}))
mock.module('@/lib/messaging/runtime/read-page-context', () => ({
  readPageContexts: async () => new Map(),
}))
/** The chats the home page said it no longer shows. */
export const leftHomeChats: string[] = []
/** The chats a side panel said it left for an empty one. */
export const leftPanelChats: { tabId?: number; conversationId: string }[] = []
mock.module('@/lib/messaging/runtime/runtimeMessages', () => ({
  RuntimeMessageType: {
    leaveHomeChat: 'runtime.leaveHomeChat',
    leavePanelChat: 'runtime.leavePanelChat',
  },
  sendRuntimeMessage: async (
    type: string,
    data: { tabId?: number; conversationId: string },
  ) => {
    if (type === 'runtime.leavePanelChat') leftPanelChats.push(data)
    else leftHomeChats.push(data.conversationId)
  },
}))
mock.module('@/lib/log-error', () => ({ logError: () => {} }))

export interface SentTurn {
  conversationId: string
  message: string
  target: { type: string; agentId?: string; providerId?: string }
  modelId?: string
  persist?: boolean
  retry?: boolean
  messageId?: string
  browserContext?: {
    activeTab?: { id?: number; url?: string }
    selectedTabs?: { id: number }[]
  }
}

/** The scripted agent server. */
export const server = {
  /** Every POST /chat body, in order. */
  turns: [] as SentTurn[],
  /** Every other request, as `METHOD /path`. */
  requests: [] as string[],
  /** What was handed to a live run, in order. */
  steered: [] as string[],
  /** The tabs those came from. */
  steeredFrom: [] as (SentTurn['browserContext'] | undefined)[],
  /** The status it answers such a message with. */
  steerStatus: 200,
  /** Saved conversations by id. */
  saved: new Map<string, Record<string, unknown>>(),
  /** HTTP status for a conversation read that should fail. */
  conversationErrors: new Map<string, number>(),
  /** Finished or live runs by conversation id, as `/state` reports them. */
  runs: new Map<string, Record<string, unknown>>(),
  /** Messages waiting for the working agent. */
  waiting: [] as PendingSteer[],
  /** Conversations whose run is about to be resumed after a restart. */
  resuming: new Set<string>(),
  /** What a Stop does to a run. Without it the server does not answer one. */
  stop: undefined as ((conversationId: string) => void) | undefined,
  /** The goal of every conversation. */
  goal: null as { text: string; status: string } | null,
  /** HTTP status for a goal write that should fail. */
  goalStatus: 200,
  /** Makes giving the working agent a message fail. */
  refuseSteer: false,
  /** Makes deleting a saved conversation fail. */
  refuseDelete: false,
  /** Milliseconds before a request (`METHOD /path`) is answered. */
  delay: (_request: string) => 0,
  /** Answers a turn: text to stream, or an HTTP error. */
  answer: (
    _turn: SentTurn,
  ): string | Response | { status: number; error: string } => 'ok',
  /** The stream of a run that a panel joins again. */
  follow: (_url: URL): Response => reply('ok'),
}

/** Back to a fresh profile and an empty server, before each test. */
export async function resetServer() {
  server.turns.length = 0
  triedSockets.length = 0
  leftHomeChats.length = 0
  leftPanelChats.length = 0
  server.requests.length = 0
  server.steered.length = 0
  server.steeredFrom.length = 0
  server.steerStatus = 200
  server.saved.clear()
  server.conversationErrors.clear()
  server.runs.clear()
  server.answer = () => 'ok'
  server.follow = () => reply('ok')
  server.waiting = []
  server.resuming.clear()
  server.stop = undefined
  server.goal = null
  server.goalStatus = 200
  server.refuseSteer = false
  server.refuseDelete = false
  server.delay = () => 0
  browserState.incognito = false
  connected.defaultId = OPENAI.id
  connected.loading = false
  storageTiming.getMs = 0
  for (const area of [chromeFake.storage.local, chromeFake.storage.session]) {
    await area.remove(Object.keys(await area.get()))
  }
}

/** Takes the panel's tab off the run routed to it, as a deletion does. */
export async function unroutePanel() {
  await chromeFake.storage.session.set({
    'roo.side_panel.conversation_views': {},
  })
}

/** An answer that starts and keeps going, like an agent at work. */
export function holdReply(): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        const chunk = { type: 'start', messageId: crypto.randomUUID() }
        controller.enqueue(
          new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`),
        )
        controller.enqueue(
          new TextEncoder().encode(
            `data: {"type":"text-start","id":"t"}\n\ndata: {"type":"text-delta","id":"t","delta":"working"}\n\n`,
          ),
        )
      },
    }),
    { headers: { 'Content-Type': 'text/event-stream' } },
  )
}

function reply(text: string): Response {
  const chunks = [
    { type: 'start', messageId: crypto.randomUUID() },
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta: text },
    { type: 'text-end', id: 't' },
    { type: 'finish' },
  ]
  return new Response(
    `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`,
    { headers: { 'Content-Type': 'text/event-stream' } },
  )
}

/** What it says of a conversation's run, or a Stop of it. */
function answerRunRequest(path: string): Response | undefined {
  const [, id = '', what] = path.match(/^\/chat\/([^/]+)\/(state|stop)$/) ?? []
  if (what === 'state' && server.resuming.has(id)) {
    return Response.json({ error: 'resuming' }, { status: 503 })
  }
  const state = what === 'state' && server.runs.get(id)
  if (state) return Response.json(state)
  if (what !== 'stop' || !server.stop) return undefined
  server.stop(id)
  return Response.json({ stopped: true })
}

/** The stream sockets the panel tried to open. */
export const triedSockets: string[] = []

// The scripted server opens none, so every stream is a fetch in the end
// (lib/browser/streamFetch.ts, which has its own tests over a real server).
globalThis.WebSocket = class {
  onclose: (() => void) | undefined
  constructor(url: string) {
    triedSockets.push(url)
    queueMicrotask(() => this.onclose?.())
  }
  close() {}
} as unknown as typeof WebSocket

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input as string, init)
  const path = new URL(request.url).pathname
  if (request.method === 'POST' && path === '/chat') {
    const turn = (await request.json()) as SentTurn
    server.turns.push(turn)
    const answer = server.answer(turn)
    if (answer instanceof Response) return answer
    return typeof answer === 'string'
      ? reply(answer)
      : Response.json({ error: answer.error }, { status: answer.status })
  }
  server.requests.push(`${request.method} ${path}`)
  const delay = server.delay(`${request.method} ${path}`)
  if (delay > 0) {
    // Like a real request, it ends when the panel gives up on it.
    init?.signal?.throwIfAborted()
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, delay)
      init?.signal?.addEventListener('abort', () => {
        clearTimeout(timer)
        reject(init.signal?.reason)
      })
    })
  }
  if (path === '/conversations') {
    return Response.json({ conversations: [...server.saved.values()] })
  }
  const saved = path.match(/^\/conversations\/([^/]+)$/)
  if (saved && request.method === 'DELETE') {
    if (server.refuseDelete) return new Response(null, { status: 500 })
    server.saved.delete(saved[1] ?? '')
    return Response.json({ deleted: true })
  }
  if (saved) {
    const failure = server.conversationErrors.get(saved[1] ?? '')
    if (failure) {
      return Response.json({ error: 'failed' }, { status: failure })
    }
    const conversation = server.saved.get(saved[1] ?? '')
    return conversation
      ? Response.json({ conversation })
      : Response.json({ error: 'not found' }, { status: 404 })
  }
  const fork = path.match(/^\/conversations\/([^/]+)\/fork$/)
  if (fork) {
    const id = crypto.randomUUID()
    server.saved.set(id, { id, targetType: 'browseros', messages: [] })
    return Response.json({ conversation: { id } })
  }
  if (/^\/chat\/[^/]+\/stream$/.test(path)) {
    return server.follow(new URL(request.url))
  }
  const run = answerRunRequest(path)
  if (run) return run
  if (path.endsWith('/steer')) {
    if (server.refuseSteer) return new Response(null, { status: 500 })
    if (server.steerStatus !== 200) {
      return Response.json({ error: 'refused' }, { status: server.steerStatus })
    }
    const steer = (await request.json()) as SentTurn
    server.steered.push(steer.message)
    server.steeredFrom.push(steer.browserContext)
    return Response.json({ steer: null })
  }
  if (path.endsWith('/steers')) return Response.json({ steers: server.waiting })
  const now = path.match(/\/steers\/([^/]+)\/now$/)
  const steer = now && server.waiting.find((each) => each.id === now[1])
  if (steer) return Response.json({ steer })
  if (path.endsWith('/goal')) {
    if (server.goalStatus !== 200) {
      return new Response(null, { status: server.goalStatus })
    }
    return Response.json({ goal: server.goal })
  }
  return Response.json({ error: 'not found' }, { status: 404 })
}) as typeof fetch

const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { MemoryRouter } = await import('react-router')
const { QueryClient, QueryClientProvider } = await import(
  '@tanstack/react-query'
)
const { useChatSession } = await import('./chat-session.hooks')

type Session = ReturnType<typeof useChatSession>

/** Mounts a view with everything a chat surface expects around it. */
export async function mountTree(tree: ReactNode, url = '/') {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: new QueryClient() },
        createElement(MemoryRouter, { initialEntries: [url] }, tree),
      ),
    )
  })
  const settle = async (ms = 30) => {
    await act(async () => {
      await Bun.sleep(ms)
    })
  }
  await settle()
  return {
    settle,
    /** Runs one user action and lets everything it started finish. */
    async run(action: () => unknown) {
      await act(async () => {
        await action()
      })
      await settle()
    },
    async unmount() {
      await act(async () => root.unmount())
    },
  }
}

/** Mounts a side panel's (or the new tab's) chat session. */
export async function mountSession(
  options?: Parameters<typeof useChatSession>[0],
  url = '/',
) {
  let current: Session | undefined
  function Probe() {
    current = useChatSession(options)
    return null
  }
  const mounted = await mountTree(createElement(Probe), url)
  const session = () => {
    if (!current) throw new Error('The session did not mount')
    return current
  }
  return {
    ...mounted,
    session,
    run: (action: (session: Session) => unknown) =>
      mounted.run(() => action(session())),
  }
}

/** Routes a run to the panel's tab, as the background does from the server. */
export async function routeRunToPanel(run: {
  conversationId: string
  runId: string
  status: string
  messages: UIMessage[]
  target?: SentTurn['target']
}) {
  server.runs.set(run.conversationId, run)
  await chromeFake.storage.session.set({
    'roo.side_panel.conversation_views': {
      7: { conversationId: run.conversationId, runId: run.runId, tabId: 7 },
    },
  })
}

export function savedConversation(
  fields: {
    id: string
    targetType: string
    agentId?: string
    providerId?: string
    modelId?: string
  },
  ...texts: string[]
) {
  const messages: UIMessage[] = texts.map((text, index) => ({
    id: `${fields.id}-${index}`,
    role: index % 2 === 0 ? 'user' : 'assistant',
    parts: [{ type: 'text', text }],
  }))
  server.saved.set(fields.id, { ...fields, messages })
}

export function shownTexts(messages: UIMessage[]): string[] {
  return messages.map(
    (message) =>
      `${message.role}: ${message.parts
        .map((part) => (part.type === 'text' ? part.text : ''))
        .join('')}`,
  )
}

/** Tells the mounted views that a tab changed, as the browser does. */
export function updateTab(
  tabId: number,
  changeInfo: chrome.tabs.OnUpdatedInfo,
  tab: chrome.tabs.Tab,
): void {
  for (const listener of tabUpdatedListeners) listener(tabId, changeInfo, tab)
}
