import { expect, it, mock } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

mock.module('@/modules/schedules/schedules.hooks', () => ({
  useScheduledJobs: () => ({ jobs: [] }),
  useScheduledJobRuns: () => ({
    jobRuns: [
      {
        id: 'run-1',
        jobId: 'job-1',
        status: 'completed',
        startedAt: '2026-01-01T00:00:00.000Z',
        result: 'the report',
        notices: ['Roo downloaded setup.exe'],
      },
    ],
  }),
}))

const { ScheduledTaskResults } = await import('./ScheduledTaskResults')

it('shows what Roo told after the end in the list too', () => {
  const noop = () => {}
  const html = renderToStaticMarkup(
    createElement(ScheduledTaskResults, {
      onViewRun: noop,
      onCancelRun: noop,
      onRetryRun: noop,
    }),
  )
  expect(html).toContain('the report\n\nRoo downloaded setup.exe')
})
