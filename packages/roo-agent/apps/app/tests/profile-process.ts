/**
 * One open browser profile: the real schedule and panel-stream background
 * code, with chrome's alarms and storage kept in a file so the profile can be
 * closed (the process killed) and opened again. Alarms never go off alone; the
 * test fires them. Usage: bun profile-process.ts <serverPort> <stateFile>
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'

const [serverPort, stateFile] = process.argv.slice(2)

interface ProfileState {
  storage: Record<string, unknown>
  alarms: Record<string, unknown>
}
const state: ProfileState = existsSync(stateFile)
  ? JSON.parse(readFileSync(stateFile, 'utf8'))
  : { storage: {}, alarms: {} }
const save = () => writeFileSync(stateFile, JSON.stringify(state))

/** Moved ahead by a test, so the next occurrence comes due without a wait. */
let clockAheadMs = 0
const RealDate = Date
globalThis.Date = class extends RealDate {
  constructor(...args: Array<number | string | Date>) {
    const now = RealDate.now() + clockAheadMs
    super(...((args.length === 0 ? [now] : args) as [number]))
  }
  static override now() {
    return RealDate.now() + clockAheadMs
  }
} as DateConstructor

/** What the background does twice a minute; a test says when. */
let lookAtClock = () => {}
const realSetInterval = globalThis.setInterval
globalThis.setInterval = ((run: () => void, ms: number) => {
  if (ms === 30_000) lookAtClock = run
  else return realSetInterval(run, ms)
}) as typeof setInterval

type AlarmListener = (alarm: { name: string }) => unknown
type MessageListener = (message: unknown, sender: unknown) => unknown
const alarmListeners: AlarmListener[] = []
const messageListeners: MessageListener[] = []
const startupListeners: Array<() => unknown> = []
const notifications: string[] = []
const event = { addListener: () => {}, removeListener: () => {} }

const storageArea = {
  get: async (keys?: string | string[] | null) => {
    const wanted =
      typeof keys === 'string' ? [keys] : (keys ?? Object.keys(state.storage))
    return Object.fromEntries(
      wanted
        .filter((key) => key in state.storage)
        .map((key) => [key, state.storage[key]]),
    )
  },
  set: async (items: Record<string, unknown>) => {
    Object.assign(state.storage, items)
    save()
  },
  remove: async (keys: string | string[]) => {
    for (const key of [keys].flat()) delete state.storage[key]
    save()
  },
  onChanged: event,
}

const fakeChrome = {
  runtime: {
    id: 'roo',
    getURL: (path: string) => path,
    onMessage: {
      addListener: (fn: MessageListener) => messageListeners.push(fn),
      removeListener: () => {},
    },
    onStartup: {
      addListener: (fn: () => unknown) => startupListeners.push(fn),
    },
    onInstalled: event,
  },
  storage: {
    local: storageArea,
    session: storageArea,
    sync: storageArea,
    managed: storageArea,
    onChanged: event,
  },
  alarms: {
    create: async (
      name: string,
      info: { when?: number; delayInMinutes?: number },
    ) => {
      const scheduledTime =
        info.when ?? Date.now() + (info.delayInMinutes ?? 0) * 60_000
      state.alarms[name] = { ...info, name, scheduledTime }
      save()
    },
    get: async (name: string) => state.alarms[name],
    getAll: async () => Object.values(state.alarms),
    clear: async (name: string) => {
      delete state.alarms[name]
      save()
    },
    onAlarm: { addListener: (fn: AlarmListener) => alarmListeners.push(fn) },
  },
  notifications: {
    create: async (id: string) => {
      notifications.push(id)
    },
    onClicked: event,
    clear: async () => {},
  },
  tabs: { sendMessage: async () => {} },
  browserOS: {
    getPref: (_name: string, callback: (pref: unknown) => void) =>
      callback({ value: Number(serverPort) }),
  },
}
Object.assign(globalThis, { chrome: fakeChrome, browser: fakeChrome })

/**
 * As on a sleeping computer: new requests are refused while the connection
 * that shows the profile as open stays up.
 */
let offline = false
const openChats = new Set<AbortController>()
const plainFetch = globalThis.fetch
/** The connection by which the server sees that the profile is open. */
const openPanels = new Set<AbortController>()
const fetchPanels = (input: string | URL | Request, init?: RequestInit) => {
  const connection = new AbortController()
  openPanels.add(connection)
  const signals = [connection.signal, init?.signal].filter((each) => !!each)
  return plainFetch(input, { ...init, signal: AbortSignal.any(signals) })
}
const breakPanels = () => {
  for (const panel of openPanels) panel.abort(new TypeError('network error'))
  openPanels.clear()
}
globalThis.fetch = (async (
  input: string | URL | Request,
  options?: RequestInit,
) => {
  if (offline) throw new TypeError('Failed to fetch')
  // The server only lets Roo's own pages stop a run; a browser says who asks.
  const headers = new Headers(options?.headers)
  headers.set('Origin', 'chrome-extension://roo')
  const init = { ...options, headers }
  const url = String(input instanceof Request ? input.url : input)
  if (/\/chat\/panels(\?|$)/.test(url)) return fetchPanels(input, init)
  if (!/\/chat(\/[^/]+\/stream)?$/.test(url)) return plainFetch(input, init)
  const connection = new AbortController()
  openChats.add(connection)
  const signals = [connection.signal, init.signal].filter((each) => !!each)
  return plainFetch(input, { ...init, signal: AbortSignal.any(signals) })
}) as typeof fetch
const breakChats = () => {
  for (const chat of openChats) chat.abort(new TypeError('network error'))
  openChats.clear()
}

const { createConversationPanelBroker } = await import(
  '@/lib/browser/conversationPanelBroker.browser'
)
const { scheduledJobRuns } = await import(
  '@/entrypoints/background/scheduledJobRuns'
)

/** Pauses or resumes a task the way the Scheduled tasks page does. */
async function toggleJob(jobId: string, enabled: boolean): Promise<void> {
  const { QueryClient, QueryClientProvider } = await import(
    '@tanstack/react-query'
  )
  const { createElement } = await import('react')
  const { renderToStaticMarkup } = await import('react-dom/server')
  const { useScheduledJobs, useScheduledJobsQuery } = await import(
    '@/modules/schedules/schedules.hooks'
  )
  const client = new QueryClient()
  await client.fetchQuery(useScheduledJobsQuery.getFetchOptions())
  let toggle: ReturnType<typeof useScheduledJobs>['toggleJob'] | undefined
  const Page = () => {
    toggle = useScheduledJobs().toggleJob
    return null
  }
  renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(Page)),
  )
  await toggle?.(jobId, enabled)
}

/** Asks the background as the Scheduled tasks page does. */
async function fromPage(type: string, data: unknown): Promise<unknown> {
  const request = { id: 1, type, data, timestamp: Date.now() }
  const answers = messageListeners.map((listen) => listen(request, {}))
  return ((await answers.find(Boolean)) as { res: unknown }).res
}

void createConversationPanelBroker().start()
await scheduledJobRuns()

process.on(
  'message',
  async (message: { id: number; op: string; name?: string }) => {
    let result: unknown = null
    if (message.op === 'fire') {
      const name = message.name ?? ''
      const alarm = state.alarms[name] as { name: string } | undefined
      // A one-shot alarm is gone once it fires.
      if (!name.startsWith('scheduled-job-')) delete state.alarms[name]
      for (const listener of alarmListeners) void listener(alarm ?? { name })
    }
    if (message.op === 'startup') {
      for (const listener of startupListeners) void listener()
    }
    if (message.op === 'pause') await toggleJob(message.name ?? '', false)
    if (message.op === 'resume') await toggleJob(message.name ?? '', true)
    if (message.op === 'advance') clockAheadMs += Number(message.name) * 60_000
    if (message.op === 'offline') offline = message.name === 'yes'
    if (message.op === 'breakChats') breakChats()
    if (message.op === 'breakPanels') breakPanels()
    if (message.op === 'runNow') {
      result = await fromPage('runScheduledJob', { jobId: message.name })
    }
    if (message.op === 'stop') {
      result = await fromPage('cancelScheduledJobRun', { runId: message.name })
    }
    if (message.op === 'zone') {
      // biome-ignore lint/style/noProcessEnv: sets the process time zone
      process.env.TZ = message.name
      lookAtClock()
    }
    if (message.op === 'alarms') result = Object.keys(state.alarms)
    if (message.op === 'notifications') result = notifications
    if (message.op === 'profileId') {
      const { browserProfileId } = await import('@/lib/schedules/thisWorker')
      result = await browserProfileId()
    }
    process.send?.({ id: message.id, result })
  },
)
process.send?.({ ready: true })
