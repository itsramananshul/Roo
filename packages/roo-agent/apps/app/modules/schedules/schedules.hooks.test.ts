import { beforeEach, expect, it, mock } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ScheduledJob } from '@/lib/schedules/scheduleTypes'

let jobs: ScheduledJob[] = []
let saved: ScheduledJob | undefined
let serverUp = true
let runResult: { success: boolean; error?: string } = { success: true }
const alarms = new Set<string>()
const createdAlarms: string[] = []

mock.module('./schedules.api', () => ({
  listScheduledJobs: async () => [],
  listScheduledJobRuns: async () => [],
  putScheduledJob: async (job: ScheduledJob) => {
    saved = job
  },
  deleteScheduledJob: async () => {
    if (!serverUp) throw new Error('Failed to fetch')
  },
}))
mock.module('./schedules.revision', () => ({
  watchScheduleRevision: () => () => {},
}))
mock.module('@/lib/messaging/schedules/scheduleMessages', () => ({
  sendScheduleMessage: async () => runResult,
}))
mock.module('@/lib/schedules/retry', () => ({
  clearRetryAlarms: async () => {},
}))
mock.module('@/lib/schedules/createAlarmFromJob', () => ({
  createAlarmFromJob: async (job: ScheduledJob) => {
    createdAlarms.push(job.id)
    alarms.add(`scheduled-job-${job.id}`)
  },
  clearJobAlarm: async (jobId: string) => {
    alarms.delete(`scheduled-job-${jobId}`)
  },
}))
mock.module('@/lib/schedules/thisWorker', () => ({
  browserProfileId: async () => 'this-profile',
}))
globalThis.chrome = {
  alarms: {
    get: async (name: string) =>
      alarms.has(name) ? ({ name } as chrome.alarms.Alarm) : undefined,
    clear: async (name: string) => alarms.delete(name),
  },
} as unknown as typeof chrome

const { useScheduledJobs, useScheduledJobRuns } = await import(
  './schedules.hooks'
)

/** The value a hook returns; its actions need no mounted component. */
function read<T>(hook: () => T): T {
  let value: T | undefined
  const client = new QueryClient()
  client.setQueryData(['scheduled-jobs'], jobs)
  const Probe = () => {
    value = hook()
    return null
  }
  renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(Probe)),
  )
  return value as T
}

const report: ScheduledJob = {
  id: '1',
  name: 'Report',
  query: 'send the report',
  scheduleType: 'hourly',
  scheduleInterval: 24,
  enabled: true,
  homeProfileId: 'other-profile',
  homeSince: new Date(0).toISOString(),
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
}

beforeEach(() => {
  jobs = [report]
  saved = undefined
  serverUp = true
  runResult = { success: true }
  alarms.clear()
  alarms.add('scheduled-job-1')
  createdAlarms.length = 0
})

// The task stays listed as enabled, so it has to keep running too.
it('keeps the alarm of a task that could not be deleted', async () => {
  serverUp = false
  await expect(read(useScheduledJobs).removeJob('1')).rejects.toThrow()
  expect([...alarms]).toEqual(['scheduled-job-1'])
})

it('clears the alarm of a deleted task', async () => {
  await read(useScheduledJobs).removeJob('1')
  expect(alarms.size).toBe(0)
})

it('rejects when a run could not be started or cancelled', async () => {
  runResult = { success: false, error: 'Cannot reach the Roo server' }
  await expect(read(useScheduledJobs).runJob('1')).rejects.toThrow(
    'Cannot reach the Roo server',
  )
  await expect(read(useScheduledJobRuns).cancelJobRun('run-1')).rejects.toThrow(
    'Cannot reach the Roo server',
  )
})

/** Saved just now, so the wait for the next run starts here. */
const expectSetUpNow = () =>
  expect(Date.now() - Date.parse(saved?.homeSince ?? '')).toBeLessThan(5_000)

it('makes the profile a task is added or edited in its home', async () => {
  await read(useScheduledJobs).addJob({ ...report, homeProfileId: undefined })
  expect(saved?.homeProfileId).toBe('this-profile')
  expectSetUpNow()
  saved = undefined
  await read(useScheduledJobs).editJob('1', { ...report, name: 'New name' })
  expect(saved).toMatchObject({ id: '1', homeProfileId: 'this-profile' })
  expectSetUpNow()
})

// Pausing cleared the alarm of the profile it was paused in. If that one
// stayed its home, the others would wait for a run that never comes.
it('makes the profile a task is switched on in its home', async () => {
  jobs = [{ ...report, enabled: false }]
  await read(useScheduledJobs).toggleJob('1', true)
  expect(saved).toMatchObject({ enabled: true, homeProfileId: 'this-profile' })
  expectSetUpNow()
})

it('leaves the alarm of an interval task alone when only its name changes', async () => {
  const atHome = { ...report, homeProfileId: 'this-profile' }
  jobs = [atHome]
  await read(useScheduledJobs).editJob('1', { ...atHome, name: 'Renamed' })
  expect(createdAlarms).toEqual([])
  expect([...alarms]).toEqual(['scheduled-job-1'])
  expect(saved?.homeSince).toBe(atHome.homeSince)
})

it('sets the alarm when a task is edited in a profile that has none', async () => {
  const atHome = { ...report, homeProfileId: 'this-profile' }
  jobs = [atHome]
  alarms.clear()
  await read(useScheduledJobs).editJob('1', { ...atHome, name: 'Renamed' })
  expect(createdAlarms).toEqual(['1'])
})

it('rebuilds the alarm when the task moves to another home profile', async () => {
  await read(useScheduledJobs).editJob('1', { ...report, name: 'Renamed' })
  expect(createdAlarms).toEqual(['1'])
})

it('rebuilds the alarm when the schedule changes', async () => {
  const atHome = { ...report, homeProfileId: 'this-profile' }
  jobs = [atHome]
  await read(useScheduledJobs).editJob('1', {
    ...atHome,
    scheduleInterval: 12,
  })
  expect(createdAlarms).toEqual(['1'])
})

it('leaves the home of a task alone when it is paused', async () => {
  await read(useScheduledJobs).toggleJob('1', false)
  expect(saved).toMatchObject({
    enabled: false,
    homeProfileId: 'other-profile',
    homeSince: report.homeSince,
  })
})
