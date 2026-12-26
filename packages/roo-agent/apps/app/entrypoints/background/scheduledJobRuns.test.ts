import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { watchAlarmName } from '@/lib/schedules/retry'
import type {
  ScheduledJob,
  ScheduledJobRun,
} from '@/lib/schedules/scheduleTypes'
import { scheduledSlot } from '@/lib/schedules/slots'
import type { RunIdentity } from '@/modules/schedules/schedules.api'

let jobs: ScheduledJob[] = []
const runs = new Map<string, ScheduledJobRun>()
let chats = 0
const failures: string[] = []
let failSaving: (run: ScheduledJobRun) => boolean = () => false
const createdAlarms: string[] = []

// Which profile gets a run is tested with real profiles and the real server
// in tests/scheduled-tasks-profiles.test.ts; here it is always this one.
mock.module('@/lib/schedules/thisWorker', () => ({
  thisWorker: async () => ({ profileId: 'p', workerId: 'w', ownSetup: false }),
}))
mock.module('@/modules/schedules/schedules.api', () => ({
  claimScheduledRun: async (_jobId: string, run: RunIdentity) => ({
    state: 'granted',
    run,
    resumed: false,
  }),
  announceScheduledRuns: async () => {},
  reportScheduledRunOutcome: async () => {},
  listRunsWithLiveIdsOrNull: async () => ({
    runs: [...runs.values()],
    liveRunIds: [],
  }),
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
  notifyRunFailed: async ({ error }: { error: string }) => {
    failures.push(error)
  },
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

  it('does not repeat what another profile did before the server restarted', async () => {
    const watched = job('g')
    jobs = [watched]
    const slot = scheduledSlot(watched, new Date()) ?? ''
    const watch = { name: watchAlarmName('g', slot) }
    runs.set('theirs', {
      id: 'theirs',
      jobId: 'g',
      status: 'completed',
      startedAt: new Date().toISOString(),
    })
    await listeners[0]?.(watch)
    expect(chats).toBe(0)

    runs.clear()
    await listeners[0]?.(watch)
    expect(chats).toBe(1)
  })

  it('does not run a task whose agent was deleted, and says why', async () => {
    jobs = [job('g', { deletedProviderName: 'My Claude', maxRetries: 2 })]
    createdAlarms.length = 0
    failures.length = 0
    await fire('g')
    expect(chats).toBe(0)
    const reason =
      '"My Claude" was deleted, so this task did not run. Edit the task and choose another agent or model.'
    expect([...runs.values()]).toMatchObject([
      { status: 'failed', result: reason, error: reason },
    ])
    // Trying again cannot help until another one is chosen.
    expect(createdAlarms.filter((name) => name.includes('retry'))).toEqual([])
    expect(failures).toEqual([reason])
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
