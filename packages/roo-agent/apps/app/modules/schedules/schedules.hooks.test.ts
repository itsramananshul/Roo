import { beforeEach, expect, it, mock } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

let serverUp = true
let runResult: { success: boolean; error?: string } = { success: true }
const alarms = new Set<string>()

mock.module('./schedules.api', () => ({
  listScheduledJobs: async () => [],
  listScheduledJobRuns: async () => [],
  putScheduledJob: async () => {},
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
  createAlarmFromJob: async () => {},
}))
mock.module('@/lib/schedules/thisWorker', () => ({
  browserProfileId: async () => 'p',
}))
globalThis.chrome = {
  alarms: { clear: async (name: string) => alarms.delete(name) },
} as unknown as typeof chrome

const { useScheduledJobs, useScheduledJobRuns } = await import(
  './schedules.hooks'
)

/** The value a hook returns; its actions need no mounted component. */
function read<T>(hook: () => T): T {
  let value: T | undefined
  const Probe = () => {
    value = hook()
    return null
  }
  renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: new QueryClient() },
      createElement(Probe),
    ),
  )
  return value as T
}

beforeEach(() => {
  serverUp = true
  runResult = { success: true }
  alarms.clear()
  alarms.add('scheduled-job-1')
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
