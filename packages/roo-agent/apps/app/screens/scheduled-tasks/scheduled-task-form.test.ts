import { expect, it } from 'bun:test'
import { scheduledTaskFormSchema } from './scheduled-task-form'

const task = {
  name: ' Morning brief ',
  query: 'Check my email',
  scheduleType: 'daily',
  scheduleTime: '09:00',
  scheduleInterval: 1,
  enabled: true,
  maxRetries: 0,
  notifyOnFailure: false,
}

it('trims the name', () => {
  expect(scheduledTaskFormSchema.parse(task).name).toBe('Morning brief')
})

// The spaces were stripped after the check, so the server refused the task and
// the form only said to try again.
it('asks for a name and a prompt when they are only spaces', () => {
  const result = scheduledTaskFormSchema.safeParse({
    ...task,
    name: '   ',
    query: ' \n ',
  })
  expect(result.error?.issues.map((issue) => issue.message)).toEqual([
    'Name is required',
    'Prompt is required',
  ])
})

it('does not check an interval that a daily task does not use', () => {
  const result = scheduledTaskFormSchema.safeParse({
    ...task,
    scheduleType: 'daily',
    scheduleInterval: 90,
  })
  expect(result.success).toBe(true)
})

it('still checks the interval of hourly and minutes tasks', () => {
  const messages = (scheduleType: 'hourly' | 'minutes', value: number) =>
    scheduledTaskFormSchema
      .safeParse({
        ...task,
        scheduleType,
        scheduleTime: undefined,
        scheduleInterval: value,
      })
      .error?.issues.map((issue) => issue.message)
  expect(messages('minutes', 90)).toEqual(['Interval must be 60 or less'])
  expect(messages('minutes', 0)).toEqual(['Interval must be at least 1'])
  expect(messages('hourly', 1.5)).toEqual(['Interval must be a whole number'])
  expect(messages('hourly', 24)).toBeUndefined()
})
