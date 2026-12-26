import { expect, it } from 'bun:test'
import { ALREADY_RUNNING_MESSAGE, runErrorText } from './runError'

it('says that a task is already running instead of "try again"', () => {
  expect(runErrorText(new Error(ALREADY_RUNNING_MESSAGE))).toBe(
    'This task is already running',
  )
  expect(runErrorText(new Error('Failed to fetch'))).toBe(
    'Couldn’t run the scheduled task. Please try again.',
  )
})
