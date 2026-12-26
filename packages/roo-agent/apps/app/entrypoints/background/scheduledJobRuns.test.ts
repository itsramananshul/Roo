import { beforeEach, describe, expect, it, mock } from 'bun:test'
import type {
  ScheduledJob,
  ScheduledJobRun,
} from '@/lib/schedules/scheduleTypes'

let jobs: ScheduledJob[] = []
const runs = new Map<string, ScheduledJobRun>()
let chats = 0
let failSaving: (run: ScheduledJobRun) => boolean = () => false
const createdAlarms: string[] = []

mock.module('@/modules/schedules/schedules.api', () => ({
  listScheduledJobsOrNull: async () => jobs,
  listScheduledJobRunsOrNull: async () => [...runs.values()],
  putScheduledJob: async () => {},
  putScheduledJobRun: async (run: ScheduledJobRun) => {
    if (failSaving(run)) throw new Error('Failed to save run (500)')
    runs.set(run.id, run)
  },
}))
mock.module('@/lib/schedules/getChatServerResponse', () => ({
  getChatServerResponse: async () => {
    chats++
    return { text: 'ok', finalResult: 'ok', executionLog: '', toolCalls: [] }
  },
}))
mock.module('@/lib/messaging/schedules/scheduleMessages', () => ({
  onScheduleMessage: () => {},
}))
mock.module('./scheduleNotifications', () => ({
  notifyRunFailed: async () => {},
  registerScheduleNotificationClicks: () => {},
}))

type AlarmListener = (alarm: { name: string }) => Promise<void>
const listeners: AlarmListener[] = []
const clearedAlarms: string[] = []
;(globalThis as unknown as { chrome: unknown }).chrome = {
  alarms: {
    create: async (name: string) => {
      createdAlarms.push(name)
    },
    get: async () => undefined,
    getAll: async () => [],
    clear: async (name: string) => {
      clearedAlarms.push(name)
    },
    onAlarm: { addListener: (fn: AlarmListener) => listeners.push(fn) },
  },
  runtime: {
    onStartup: { addListener: () => {} },
    onInstalled: { addListener: () => {} },
  },
}

const { scheduledJobRuns } = await import('./scheduledJobRuns')
await scheduledJobRuns()

const job = (id: string, overrides: Partial<ScheduledJob> = {}) => ({
  id,
  name: 'Report',
  query: 'send the report',
  scheduleType: 'daily' as const,
  scheduleTime: '09:00',
  enabled: true,
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
  ...overrides,
})

const fire = (id: string) => listeners[0]?.({ name: `scheduled-job-${id}` })

describe('a scheduled alarm', () => {
  beforeEach(() => {
    jobs = []
    runs.clear()
    clearedAlarms.length = 0
    chats = 0
  })

  it('runs its task', async () => {
    jobs = [job('a')]
    await fire('a')
    expect(chats).toBe(1)
    expect([...runs.values()].map((run) => run.status)).toEqual(['completed'])
  })

  it('never repeats a finished task because its result could not be saved', async () => {
    jobs = [job('e', { maxRetries: 2 })]
    createdAlarms.length = 0
    failSaving = (run) => run.status === 'completed' && Boolean(run.toolCalls)
    await fire('e')
    // Saved without the tool details rather than not at all.
    expect([...runs.values()]).toMatchObject([
      { status: 'completed', finalResult: 'ok' },
    ])

    jobs = [job('f', { maxRetries: 2 })]
    failSaving = (run) => run.status === 'completed'
    await fire('f')
    failSaving = () => false
    expect(createdAlarms.filter((name) => name.includes('retry'))).toEqual([])
  })

  it('does not run a task paused or deleted from another profile', async () => {
    jobs = [job('c', { enabled: false })]
    await fire('c')
    await fire('gone')
    expect(chats).toBe(0)
    // A paused task keeps its alarm for when it is resumed.
    expect(clearedAlarms).toEqual(['scheduled-job-gone'])
  })
})
