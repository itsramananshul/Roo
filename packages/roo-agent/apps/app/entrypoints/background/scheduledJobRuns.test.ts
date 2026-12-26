import { beforeEach, describe, expect, it, mock } from 'bun:test'
import type {
  ScheduledJob,
  ScheduledJobRun,
} from '@/lib/schedules/scheduleTypes'

let jobs: ScheduledJob[] = []
const runs = new Map<string, ScheduledJobRun>()
let chats = 0

mock.module('@/modules/schedules/schedules.api', () => ({
  listScheduledJobsOrNull: async () => jobs,
  listScheduledJobRunsOrNull: async () => [...runs.values()],
  putScheduledJob: async () => {},
  putScheduledJobRun: async (run: ScheduledJobRun) => {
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
    create: async () => {},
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

  it('does not run a task paused or deleted from another profile', async () => {
    jobs = [job('c', { enabled: false })]
    await fire('c')
    await fire('gone')
    expect(chats).toBe(0)
    // A paused task keeps its alarm for when it is resumed.
    expect(clearedAlarms).toEqual(['scheduled-job-gone'])
  })
})
