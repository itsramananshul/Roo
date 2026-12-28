/**
 * One computer with one Roo on it, whose clock and time zone a test sets: the
 * real background code and server routes in one process, with chrome's alarms
 * going off when the clock gets there. Sent a list of steps, it answers what
 * the task did. Usage: bun time-zone-world.ts <dbPath>
 */

import type { ScheduledJob } from '@/lib/schedules/scheduleTypes'

export type Step =
  /** Opens Roo after the clock or the time zone was set. */
  | { do: 'start' }
  /** Saves the task as the Scheduled tasks page does. */
  | { do: 'save'; job: Partial<ScheduledJob> }
  /** Changes the task as the Scheduled tasks page does. */
  | { do: 'edit'; job: Partial<ScheduledJob> }
  /** Closes Roo and its server and opens them again. */
  | { do: 'reopen' }
  /** Sets the clock by its local time, without any alarm going off. */
  | { do: 'clock'; to: string }
  /** The computer now is in this time zone. */
  | { do: 'zone'; to: string }
  /** Roo compares its alarms with the clock, as it does twice a minute. */
  | { do: 'look' }
  /** Time passes: alarms go off, and Roo looks at the clock. */
  | { do: 'wait'; hours: number }
  /** Time passes while the computer sleeps or Roo is closed. */
  | { do: 'sleep'; hours: number }
  /** The server cannot be reached until the next `online`. */
  | { do: 'offline' }
  | { do: 'online' }
  /** An alarm as the version before this one left it. */
  | { do: 'forget' }

export interface Outcome {
  /** Local times at which the agent was started. */
  runs: string[]
  /** Error texts of the runs in the history, oldest first. */
  errors: string[]
  notifications: string[]
}

const RealDate = Date
let now = RealDate.UTC(2026, 0, 1)
globalThis.Date = class extends RealDate {
  constructor(...args: Array<number | string | Date>) {
    super(...((args.length === 0 ? [now] : args) as [number]))
  }
  static override now() {
    return now
  }
} as DateConstructor
// biome-ignore lint/style/noProcessEnv: sets the process time zone
const env = process.env

interface Alarm {
  name: string
  scheduledTime: number
  periodInMinutes?: number
}
const alarms = new Map<string, Alarm>()
const stored: Record<string, unknown> = {}
const alarmListeners: Array<(alarm: Alarm) => Promise<void>> = []
const startupListeners: Array<() => Promise<void>> = []
const event = { addListener: () => {}, removeListener: () => {} }
let outcome: Outcome = { runs: [], errors: [], notifications: [] }

const area = {
  get: async (keys?: string | string[] | null) =>
    Object.fromEntries(
      (typeof keys === 'string' ? [keys] : (keys ?? Object.keys(stored)))
        .filter((key) => key in stored)
        .map((key) => [key, structuredClone(stored[key])]),
    ),
  set: async (items: Record<string, unknown>) => {
    Object.assign(stored, structuredClone(items))
  },
  remove: async (keys: string | string[]) => {
    for (const key of [keys].flat()) delete stored[key]
  },
  onChanged: event,
}
const fakeChrome = {
  runtime: {
    id: 'roo',
    getURL: (path: string) => path,
    onMessage: event,
    onStartup: {
      addListener: (fn: () => Promise<void>) => startupListeners.push(fn),
    },
    onInstalled: event,
  },
  storage: {
    local: area,
    session: area,
    sync: area,
    managed: area,
    onChanged: event,
  },
  alarms: {
    create: async (
      name: string,
      info: {
        when?: number
        delayInMinutes?: number
        periodInMinutes?: number
      },
    ) => {
      const delay = info.delayInMinutes ?? info.periodInMinutes ?? 0
      alarms.set(name, {
        name,
        scheduledTime: info.when ?? now + delay * 60_000,
        periodInMinutes: info.periodInMinutes,
      })
    },
    get: async (name: string) => structuredClone(alarms.get(name)),
    getAll: async () => structuredClone([...alarms.values()]),
    clear: async (name: string) => alarms.delete(name),
    onAlarm: {
      addListener: (fn: (alarm: Alarm) => Promise<void>) =>
        alarmListeners.push(fn),
    },
  },
  notifications: {
    create: async (_id: string, { message }: { message: string }) => {
      outcome.notifications.push(message)
    },
    onClicked: event,
    clear: async () => {},
  },
  browserOS: {
    getPref: (_name: string, callback: (pref: unknown) => void) =>
      callback({ value: 9 }),
  },
}
Object.assign(globalThis, { chrome: fakeChrome, browser: fakeChrome })

let look: () => Promise<void> = async () => {}
const realSetInterval = globalThis.setInterval
globalThis.setInterval = ((run: () => Promise<void>, ms: number) => {
  if (ms === 30_000) look = run
  else return realSetInterval(run, ms)
}) as typeof setInterval

// The server's own files, kept out of the extension's type check.
const SERVER = '../../server/src'
const [{ initializeDb }, { RunClaims }, stores, runStore, jobs, runs, hono] =
  await Promise.all(
    [
      'lib/db',
      'lib/schedules/run-claims',
      'lib/schedules/schedule-store',
      'lib/schedules/run-store',
      'api/routes/scheduled-jobs',
      'api/routes/scheduled-job-runs',
    ]
      .map((path) => import(`${SERVER}/${path}`))
      .concat(import('hono')),
  )
initializeDb({ dbPath: process.argv[2] ?? '' })
const newServer = () => {
  const claims = new RunClaims({
    jobs: stores.dbScheduledJobStore,
    runs: runStore.dbScheduledJobRunStore,
    reconnectGraceMs: 3_600_000,
  })
  const routes = new hono.Hono()
  routes.route('/scheduled-jobs', jobs.createScheduledJobRoutes({ claims }))
  routes.route(
    '/scheduled-job-runs',
    runs.createScheduledJobRunRoutes({ claims }),
  )
  return routes
}
let schedules = newServer()
const app = new hono.Hono()
const pad = (value: number) => String(value).padStart(2, '0')
app.post('/chat', () => {
  const at = new Date()
  outcome.runs.push(
    `${at.getMonth() + 1}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`,
  )
  const chunks = [
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta: 'done' },
    { type: 'finish', finishReason: 'stop' },
  ]
  return new Response(
    chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join(''),
    { headers: { 'Content-Type': 'text/event-stream' } },
  )
})

app.all('*', (c: { req: { raw: Request } }) => schedules.fetch(c.req.raw))

let online = true
/** Requests under way, to know when the background has nothing left to do. */
let busy = 0
// Streams go through the fetch below, at no cost in time.
globalThis.WebSocket = class {
  onclose: (() => void) | undefined
  constructor() {
    queueMicrotask(() => this.onclose?.())
  }
  close() {}
} as unknown as typeof WebSocket

globalThis.fetch = (async (input: string | URL | Request, init) => {
  if (!online) throw new Error('Unable to connect')
  busy++
  try {
    return await app.request(input as string, init)
  } finally {
    busy--
  }
}) as typeof fetch

async function idle(): Promise<void> {
  for (let quiet = 0; quiet < 5; ) {
    await new Promise((resolve) => setImmediate(resolve))
    quiet = busy === 0 ? quiet + 1 : 0
  }
}

const BACKGROUND = '@/entrypoints/background/scheduledJobRuns'
const { scheduledJobRuns } = await import(BACKGROUND)
const { clearJobAlarm, createAlarmFromJob } = await import(
  '@/lib/schedules/createAlarmFromJob'
)
const { listScheduledJobRuns, listScheduledJobs, putScheduledJob } =
  await import('@/modules/schedules/schedules.api')
await scheduledJobRuns()

/** A new background and server that only know what was saved. */
async function reopen(): Promise<void> {
  alarmListeners.length = 0
  startupListeners.length = 0
  schedules = newServer()
  for (const path of Object.keys(require.cache)) {
    if (/background\/scheduledJob\w+\.ts$|scheduleMessages\.ts$/.test(path)) {
      delete require.cache[path]
    }
  }
  const fresh = await import(BACKGROUND)
  if (fresh.scheduledJobRuns === scheduledJobRuns) {
    throw new Error('The background was not started anew')
  }
  await fresh.scheduledJobRuns()
}

async function edit(jobId: string, changes: Partial<ScheduledJob>) {
  const job = (await listScheduledJobs()).find(({ id }) => id === jobId)
  if (!job) throw new Error('No task to edit')
  const at = new Date().toISOString()
  const edited = { ...job, ...changes, homeSince: at, updatedAt: at }
  await putScheduledJob(edited)
  if (edited.enabled) await createAlarmFromJob(edited)
  else await clearJobAlarm(jobId)
}

/** Lets the clock run to `end`; what went off meanwhile does so at the end. */
async function pass(end: number, awake: boolean): Promise<void> {
  for (;;) {
    const [next] = [...alarms.values()]
      .filter((alarm) => alarm.scheduledTime <= end)
      .sort((a, b) => a.scheduledTime - b.scheduledTime)
    if (!next || !awake) break
    now = Math.max(now, next.scheduledTime)
    await ring(next)
  }
  now = end
}

async function ring(alarm: Alarm): Promise<void> {
  const { name, periodInMinutes } = alarm
  const fired = { ...alarm }
  if (periodInMinutes) alarm.scheduledTime = now + periodInMinutes * 60_000
  else alarms.delete(name)
  for (const listener of alarmListeners) await listener(fired)
  await idle()
}

async function ringOverdue(): Promise<void> {
  const overdue = [...alarms.values()].filter(
    (alarm) => alarm.scheduledTime <= now,
  )
  await Promise.all(overdue.map(ring))
}

async function take(step: Step, jobId: string): Promise<void> {
  if (step.do === 'zone') env.TZ = step.to
  if (step.do === 'clock') now = new RealDate(step.to).getTime()
  if (step.do === 'offline') online = false
  if (step.do === 'online') online = true
  if (step.do === 'forget') delete stored[`scheduled-day:${jobId}`]
  if (step.do === 'look') await look()
  if (step.do === 'wait') await pass(now + step.hours * 3_600_000, true)
  if (step.do === 'sleep') {
    await pass(now + step.hours * 3_600_000, false)
  }
  if (step.do === 'edit') await edit(jobId, step.job)
  if (step.do === 'reopen') await reopen()
  if (step.do === 'start' || step.do === 'reopen') {
    await Promise.all([
      ringOverdue(),
      ...startupListeners.map((listener) => listener()),
    ])
  }
  if (step.do === 'save') {
    const at = new Date().toISOString()
    const job = {
      id: jobId,
      name: 'Report',
      query: 'send the report',
      scheduleType: 'daily' as const,
      scheduleTime: '14:00',
      enabled: true,
      maxRetries: 0,
      homeProfileId: 'this',
      homeSince: at,
      createdAt: at,
      updatedAt: at,
      ...step.job,
    }
    await putScheduledJob(job)
    await createAlarmFromJob(job)
  }
  await idle()
}

stored['browser-profile-id'] = 'this'
let nextJob = 0
process.on('message', async (steps: Step[]) => {
  outcome = { runs: [], errors: [], notifications: [] }
  alarms.clear()
  const jobId = `job-${++nextJob}`
  try {
    for (const step of steps) await take(step, jobId)
    const own = (await listScheduledJobRuns()).filter(
      (run) => run.jobId === jobId,
    )
    outcome.errors = own.flatMap(({ error }) => error ?? []).reverse()
    await app.request(`/scheduled-jobs/${jobId}`, { method: 'DELETE' })
    process.send?.(outcome)
  } catch (error) {
    process.send?.({ failure: String(error) })
  }
})
process.send?.('ready')
