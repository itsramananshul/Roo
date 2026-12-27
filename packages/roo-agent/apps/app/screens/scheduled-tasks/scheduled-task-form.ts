import { z } from 'zod/v3'

const TIME_24H = /^([01]\d|2[0-3]):[0-5]\d$/
const SUGGESTED_TIME = /^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?$/i

/**
 * Turns a time written in a suggestion link into the HH:MM value the form and
 * server expect. Anything else is left for the form to ask about.
 */
export function normalizeScheduleTime(
  value: string | null | undefined,
): string | undefined {
  const match = SUGGESTED_TIME.exec(value?.trim() ?? '')
  if (!match) return undefined
  let hours = Number(match[1])
  const minutes = Number(match[2])
  const seconds = match[3] === undefined ? 0 : Number(match[3])
  const meridiem = match[4]?.toLowerCase()
  if (minutes > 59 || seconds > 59) return undefined
  if (meridiem) {
    if (hours < 1 || hours > 12) return undefined
    if (meridiem === 'pm' && hours !== 12) hours += 12
    if (meridiem === 'am' && hours === 12) hours = 0
  } else if (hours > 23) {
    return undefined
  }
  return `${String(hours).padStart(2, '0')}:${match[2]}`
}

export const scheduledTaskFormSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, 'Name is required')
      .max(100, 'Name must be 100 characters or less'),
    query: z.string().trim().min(1, 'Prompt is required'),
    scheduleType: z.enum(['daily', 'hourly', 'minutes']),
    scheduleTime: z.string().optional(),
    scheduleInterval: z.number().optional(),
    providerId: z.string().optional(),
    enabled: z.boolean(),
    // Matches the server bound in routes/scheduled-jobs.ts.
    maxRetries: z
      .number({ invalid_type_error: 'Enter a number' })
      .int()
      .min(0, 'Cannot be negative')
      .max(10, 'At most 10 retries'),
    notifyOnFailure: z.boolean(),
  })
  .superRefine((data, ctx) => {
    if (data.scheduleType === 'daily' && !data.scheduleTime) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Time is required for daily schedule',
        path: ['scheduleTime'],
      })
    } else if (
      data.scheduleType === 'daily' &&
      data.scheduleTime &&
      !TIME_24H.test(data.scheduleTime)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Time must be in HH:MM format',
        path: ['scheduleTime'],
      })
    }
    if (data.scheduleType === 'hourly' || data.scheduleType === 'minutes') {
      const interval = data.scheduleInterval
      let message: string | undefined
      if (interval === undefined || interval < 1) {
        message = 'Interval must be at least 1'
      } else if (!Number.isInteger(interval)) {
        message = 'Interval must be a whole number'
      } else if (interval > 60) {
        message = 'Interval must be 60 or less'
      }
      if (message) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message,
          path: ['scheduleInterval'],
        })
      }
    }
  })

export type ScheduledTaskFormValues = z.infer<typeof scheduledTaskFormSchema>
