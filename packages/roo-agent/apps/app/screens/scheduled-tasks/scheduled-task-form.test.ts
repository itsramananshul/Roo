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
