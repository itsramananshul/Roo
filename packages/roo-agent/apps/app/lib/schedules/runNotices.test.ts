import { expect, it } from 'bun:test'
import { runText, untoldNotices } from './runNotices'
import type { ScheduledJobRun } from './scheduleTypes'

const run = (overrides: Partial<ScheduledJobRun>): ScheduledJobRun => ({
  id: 'run-1',
  jobId: 'job-1',
  startedAt: '2026-01-01T00:00:00.000Z',
  status: 'completed',
  ...overrides,
})

it('puts a late notice below the finished text', () => {
  expect(runText(run({ result: 'the report', notices: ['Careful'] }))).toBe(
    'the report\n\nCareful',
  )
})

it('says once what the answer already says', () => {
  const told = run({ result: 'one\n\nCareful\n\ntwo', notices: ['Careful'] })
  expect(untoldNotices(told)).toEqual([])
  expect(runText(told)).toBe('one\n\nCareful\n\ntwo')
})

it('says the same words again for a second file', () => {
  const told = run({
    result: 'one\n\nCareful',
    notices: ['Careful', 'Careful'],
  })
  expect(runText(told)).toBe('one\n\nCareful\n\nCareful')
})

it('is the notice alone when a run has no result, and nothing without both', () => {
  expect(runText(run({ status: 'running', notices: ['Careful'] }))).toBe(
    'Careful',
  )
  expect(runText(run({}))).toBe('')
})
